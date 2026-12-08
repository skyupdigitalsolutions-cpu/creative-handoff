// File: tests/transfers.test.ts

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { PlatformSetting } from '../src/config/platform-setting.model.js';
import { existsInQuarantine, headObject } from '../src/lib/storage/index.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { OutboxEvent } from '../src/modules/outbox/outbox.model.js';
import { runTransferScanJob } from '../src/modules/transfers/transfer-scan.service.js';
import { Transfer } from '../src/modules/transfers/transfer.model.js';
import { closeQueues } from '../src/queues/queues.js';
import { runCleanup } from '../src/workers/cleanup.worker.js';

import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { startFakeClamd, type FakeClamd } from './helpers/fake-clamd.js';
import { startFakeTurnstile, type FakeTurnstile } from './helpers/fake-turnstile.js';
import { EICAR, onePagePdf, pngImage, storedZip } from './helpers/fixtures.js';
import { ensureTestBucket } from './helpers/storage.js';

const app = createApp({ healthChecks: {} });
const api = () => request(app);
const GB = 1024 ** 3;
let clamd: FakeClamd | null = null;
let turnstile: FakeTurnstile;

beforeAll(async () => {
  await connectTestServices();
  await ensureTestBucket();
  if (process.env.TEST_REAL_CLAMD !== '1') clamd = await startFakeClamd(Number(process.env.CLAMAV_PORT));
  turnstile = await startFakeTurnstile(3398);
});
beforeEach(async () => {
  await resetTestData();
  cfg.reset();
  clamd?.reset();
  turnstile.setMode('normal');
});
afterAll(async () => {
  await clamd?.close();
  await turnstile.close();
  await closeQueues();
  await disconnectTestServices();
});

const setCfg = async (id: string, value: unknown) => {
  await PlatformSetting.create({ _id: id, value });
  await cfg.refresh();
};

interface StartedFile {
  id: string;
  name: string;
  partSize: number;
  parts: { partNumber: number; url: string }[];
}

const start = (body: object, ip = '203.0.113.10') =>
  api()
    .post('/api/v1/transfers')
    .set('X-Forwarded-For', ip)
    .send({ consent: true, humanCheckToken: 'pass', ...body });

/** P-48 end to end for the sender: start, upload every part, complete each file, finish. */
async function send(files: { name: string; bytes: Buffer }[], extra: object = {}, ip?: string) {
  const started = await start(
    { files: files.map((f) => ({ name: f.name, sizeBytes: f.bytes.length })), ...extra },
    ip,
  );
  if (started.status !== 201) throw new Error(JSON.stringify(started.body));
  const { transferId, manageToken } = started.body as { transferId: string; manageToken: string };
  const startedFiles = started.body.files as StartedFile[];
  for (const [i, file] of startedFiles.entries()) {
    const bytes = files[i]!.bytes;
    for (const part of file.parts) {
      const body = bytes.subarray((part.partNumber - 1) * file.partSize, part.partNumber * file.partSize);
      const res = await fetch(part.url, { method: 'PUT', body });
      if (!res.ok) throw new Error(`part ${res.status}`);
    }
    const done = await api()
      .post(`/api/v1/transfers/${transferId}/files/${file.id}/complete`)
      .set('X-Transfer-Key', manageToken);
    if (done.status !== 200) throw new Error(JSON.stringify(done.body));
  }
  const finished = await api()
    .post(`/api/v1/transfers/${transferId}/finish`)
    .set('X-Transfer-Key', manageToken);
  if (finished.status !== 200) throw new Error(JSON.stringify(finished.body));
  const token = (finished.body.downloadLink as string).split('/t/')[1]!;
  return { transferId, manageToken, token, files: startedFiles, finished };
}

/** Runs the scan job for every file, like the transfer-scan worker. */
async function scanAll(transferId: string) {
  const t = await Transfer.findById(transferId).lean();
  for (const f of t!.files) await runTransferScanJob({ transferId, fileId: f._id }, { final: false });
}

const ids = (items: unknown, key: 'messageId' | 'status') =>
  (items as Record<string, string>[]).map((item) => item[key]);

const view = (token: string) => api().get(`/api/v1/transfers/links/${token}`);
const download = (token: string, fileId: string, ip = '198.51.100.7') =>
  api().post(`/api/v1/transfers/links/${token}/files/${fileId}/download`).set('X-Forwarded-For', ip);

describe('P-48 send files', () => {
  it('shows TR-01 and the consent label', async () => {
    const res = await api().get('/api/v1/transfers/rules');
    expect(res.body.notice.message).toBe(
      'Send up to 20 files, 2 GB in total. No account needed. Links expire after 7 days.',
    );
    expect(res.body.consentLabel).toBe(
      'I agree to the Terms and confirm I have the right to share these files.',
    );
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
  });

  it('sends: link right away (TR-06, TR-07), files checked, then downloadable with original names', async () => {
    const png = await pngImage();
    const pdf = onePagePdf();
    const sent = await send(
      [
        { name: 'Diwali banner.png', bytes: png },
        { name: 'brief.pdf', bytes: pdf },
      ],
      { message: 'Final files for the launch', senderEmail: 'Sender@Example.com' },
    );
    expect(ids(sent.finished.body.notices, 'messageId')).toEqual(['TR-06', 'TR-07']);
    expect(sent.finished.body.manageLink).toContain(`/t/manage/${sent.transferId}#`);

    // Before scanning: TR-08 and automatic refresh (CFG-83); no downloads yet (BR-49.1).
    const checking = await view(sent.token);
    expect(checking.body.transfer).toMatchObject({
      state: 'checking',
      message: 'Final files for the launch',
      refreshSec: 30,
      notices: [expect.objectContaining({ messageId: 'TR-08' })],
    });
    expect(ids(checking.body.transfer.files, 'status')).toEqual(['checking', 'checking']);
    const early = await download(sent.token, sent.files[0]!.id);
    expect(early.status).toBe(409);
    expect(early.body.messageId).toBe('TR-08');

    await scanAll(sent.transferId);
    const ready = await view(sent.token);
    expect(ready.body.transfer).toMatchObject({
      state: 'active',
      canDownload: true,
      notices: [],
      refreshSec: null,
    });

    const res = await download(sent.token, sent.files[0]!.id);
    expect(res.status).toBe(200);
    const file = await fetch(res.body.url as string);
    expect(Buffer.from(await file.arrayBuffer()).equals(png)).toBe(true);
    expect(file.headers.get('content-disposition')).toBe(
      `attachment; filename*=UTF-8''${encodeURIComponent('Diwali banner.png')}`,
    );

    const stored = await Transfer.findById(sent.transferId).lean();
    expect(stored).toMatchObject({
      downloadCount: 1,
      senderEmail: 'sender@example.com',
      creatorIp: '203.0.113.10',
    });
    // BR-48.1: tokens are stored only as hashes.
    expect(JSON.stringify(stored)).not.toContain(sent.token);
    expect(JSON.stringify(stored)).not.toContain(sent.manageToken);
    // BR-48.2: a separate storage area.
    expect(stored!.files[0]!.storageKey).toBe(`public/${sent.transferId}/${sent.files[0]!.id}`);
    expect(await AuditLog.countDocuments({ action: 'TRANSFER_CREATED' })).toBe(1);
    expect(await AuditLog.findOne({ action: 'TRANSFER_DOWNLOADED' }).lean()).toMatchObject({
      ipAddress: '198.51.100.7',
    });

    // Finishing again shows the same links.
    const again = await api()
      .post(`/api/v1/transfers/${sent.transferId}/finish`)
      .set('X-Transfer-Key', sent.manageToken);
    expect(again.body.downloadLink).toBe(sent.finished.body.downloadLink);
  });

  it('AC-48.2: the EICAR file is removed and listed (TR-09); the rest stays downloadable', async () => {
    const sent = await send([
      { name: 'hero.png', bytes: await pngImage() },
      { name: 'virus.zip', bytes: storedZip([{ name: 'eicar.com', data: EICAR }]) },
    ]);
    await scanAll(sent.transferId);
    const res = await view(sent.token);
    expect(res.body.transfer.state).toBe('active');
    expect(res.body.transfer.notices).toEqual([
      expect.objectContaining({
        messageId: 'TR-09',
        message: '1 file(s) failed our security check and were removed: virus.zip.',
      }),
    ]);
    expect(ids(res.body.transfer.files, 'status')).toEqual(['ready', 'removed']);
    expect((await download(sent.token, sent.files[1]!.id)).status).toBe(404);

    const t = await Transfer.findById(sent.transferId).lean();
    const infected = t!.files[1]!;
    expect(infected).toMatchObject({ state: 'infected' });
    expect(await headObject(infected.storageKey)).toBeNull();
    expect(await existsInQuarantine(infected.storageKey)).toBe(true);
  });

  it('TR-14 when no file passes; the files are deleted', async () => {
    const sent = await send([{ name: 'virus.zip', bytes: storedZip([{ name: 'eicar.com', data: EICAR }]) }]);
    await scanAll(sent.transferId);
    const res = await view(sent.token);
    expect(res.body.transfer).toMatchObject({
      state: 'blocked',
      canDownload: false,
      notices: [expect.objectContaining({ messageId: 'TR-14' })],
    });
    expect((await download(sent.token, sent.files[0]!.id)).body.messageId).toBe('TR-14');
    expect((await Transfer.findById(sent.transferId).lean())?.purgedAt).toBeInstanceOf(Date);
  });

  it('refuses with the exact messages: consent, human check, file rules, count, total (AC-48.1)', async () => {
    const one = [{ name: 'a.png', sizeBytes: 100 }];
    const consent = await start({ files: one, consent: false });
    expect(consent.status).toBe(422);
    expect(consent.body).toMatchObject({ messageId: 'TR-16', field: 'consent' });

    const robot = await start({ files: one, humanCheckToken: 'wrong' });
    expect(robot.status).toBe(400);
    expect(robot.body.messageId).toBe('TR-05');
    expect(turnstile.calls.at(-1)).toMatchObject({
      secret: 'test-secret',
      response: 'wrong',
      remoteip: '203.0.113.10',
    });

    turnstile.setMode('down');
    const outage = await start({ files: one });
    expect(outage.status).toBe(503);
    expect(outage.body.messageId).toBe('TR-05');
    turnstile.setMode('normal');

    const exe = await start({ files: [{ name: 'tool.exe', sizeBytes: 10 }] });
    expect(exe.body).toMatchObject({ messageId: 'FD-17', field: 'files.0' });
    const empty = await start({ files: [{ name: 'a.png', sizeBytes: 0 }] });
    expect(empty.body.messageId).toBe('FD-19');

    const many = await start({
      files: Array.from({ length: 21 }, (_, i) => ({ name: `f${i}.png`, sizeBytes: 10 })),
    });
    expect(many.body).toMatchObject({
      messageId: 'TR-03',
      message: 'You can send up to 20 files in one transfer.',
    });

    const big = await start({
      files: [
        { name: 'a.mp4', sizeBytes: Math.round(1.05 * GB) },
        { name: 'b.mp4', sizeBytes: Math.round(1.05 * GB) },
      ],
    });
    expect(big.status).toBe(422);
    expect(big.body).toMatchObject({
      messageId: 'TR-02',
      message: 'These files total 2.1 GB. A public transfer can be at most 2 GB.',
    });
    expect(await Transfer.countDocuments()).toBe(0);
  });

  it('AC-48.3: the 11th transfer from one IP in a day shows TR-04; another IP still can send', async () => {
    const files = [{ name: 'a.png', sizeBytes: 100 }];
    for (let i = 0; i < 10; i += 1) expect((await start({ files }, '192.0.2.50')).status).toBe(201);
    const eleventh = await start({ files }, '192.0.2.50');
    expect(eleventh.status).toBe(429);
    expect(eleventh.body).toMatchObject({
      messageId: 'TR-04',
      message: "You've reached today's limit of 10 transfers. Please try again tomorrow.",
    });
    expect((await start({ files }, '192.0.2.51')).status).toBe(201);
  });

  it('a file whose content is not its type is dropped (FD-17); with nothing left there is no link', async () => {
    const fake = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 1)]);
    const started = await start({ files: [{ name: 'photo.png', sizeBytes: fake.length }] });
    const { transferId, manageToken } = started.body as { transferId: string; manageToken: string };
    const file = (started.body.files as StartedFile[])[0]!;
    await fetch(file.parts[0]!.url, { method: 'PUT', body: fake });
    const done = await api()
      .post(`/api/v1/transfers/${transferId}/files/${file.id}/complete`)
      .set('X-Transfer-Key', manageToken);
    expect(done.status).toBe(422);
    expect(done.body.messageId).toBe('FD-17');
    const finish = await api()
      .post(`/api/v1/transfers/${transferId}/finish`)
      .set('X-Transfer-Key', manageToken);
    expect(finish.status).toBe(404);
  });

  it('finishing while a file is still uploading shows UP-06; the sender view lists what is stored', async () => {
    const started = await start({ files: [{ name: 'a.png', sizeBytes: 100 }] });
    const { transferId, manageToken } = started.body as { transferId: string; manageToken: string };
    const finish = await api()
      .post(`/api/v1/transfers/${transferId}/finish`)
      .set('X-Transfer-Key', manageToken);
    expect(finish.status).toBe(409);
    expect(finish.body.messageId).toBe('UP-06');

    const status = await api().get(`/api/v1/transfers/${transferId}`).set('X-Transfer-Key', manageToken);
    expect(status.body.transfer).toMatchObject({
      state: 'uploading',
      files: [{ state: 'uploading', uploadedParts: [] }],
    });
    // Without the right key the transfer doesn't exist.
    expect((await api().get(`/api/v1/transfers/${transferId}`).set('X-Transfer-Key', 'nope')).status).toBe(
      404,
    );
    expect((await api().get(`/api/v1/transfers/${transferId}`)).status).toBe(404);
  });
});

describe('P-49 receive files', () => {
  it('AC-49.2: the download after the limit shows TR-12', async () => {
    await setCfg('CFG-59', {
      maxTotalBytes: 2 * GB,
      maxFiles: 20,
      expirySec: 7 * 86_400,
      maxDownloads: 2,
      transfersPerIpPerDay: 10,
    });
    const sent = await send([{ name: 'a.png', bytes: await pngImage() }]);
    await scanAll(sent.transferId);
    expect((await download(sent.token, sent.files[0]!.id)).status).toBe(200);
    expect((await download(sent.token, sent.files[0]!.id)).status).toBe(200);
    const third = await download(sent.token, sent.files[0]!.id);
    expect(third.status).toBe(429);
    expect(third.body.messageId).toBe('TR-12');
    const page = await view(sent.token);
    expect(page.body.transfer).toMatchObject({
      canDownload: false,
      notices: [expect.objectContaining({ messageId: 'TR-12' })],
    });
  });

  it('AC-49.1: after expiry the link shows TR-10, and the clean-up deletes the files', async () => {
    const sent = await send([{ name: 'a.png', bytes: await pngImage() }]);
    await scanAll(sent.transferId);
    const key = (await Transfer.findById(sent.transferId).lean())!.files[0]!.storageKey;
    await Transfer.updateOne({ _id: sent.transferId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

    const res = await view(sent.token);
    expect(res.status).toBe(410);
    expect(res.body.messageId).toBe('TR-10');
    expect((await download(sent.token, sent.files[0]!.id)).status).toBe(410);

    const result = await runCleanup();
    expect(result).toMatchObject({ transfersExpired: 1, transfersPurged: 1 });
    expect(await headObject(key)).toBeNull();
    expect((await Transfer.findById(sent.transferId).lean())?.state).toBe('expired');
  });

  it('the sender deletes early (TR-13); the link then shows TR-11', async () => {
    const sent = await send([{ name: 'a.png', bytes: await pngImage() }]);
    await scanAll(sent.transferId);
    const key = (await Transfer.findById(sent.transferId).lean())!.files[0]!.storageKey;

    const wrong = await api()
      .delete(`/api/v1/transfers/${sent.transferId}`)
      .set('X-Transfer-Key', 'not-the-key');
    expect(wrong.status).toBe(404);
    const del = await api()
      .delete(`/api/v1/transfers/${sent.transferId}`)
      .set('X-Transfer-Key', sent.manageToken);
    expect(del.body).toMatchObject({ messageId: 'TR-13', message: 'Transfer deleted.' });
    expect(await headObject(key)).toBeNull();
    expect(await AuditLog.countDocuments({ action: 'TRANSFER_DELETED' })).toBe(1);

    const res = await view(sent.token);
    expect(res.status).toBe(404);
    expect(res.body.message).toBe("This transfer isn't available. It may have been deleted.");
    expect((await view('0'.repeat(64))).body.messageId).toBe('TR-11');
  });

  it('an unfinished send is removed after CFG-30 with its partial uploads', async () => {
    const started = await start({ files: [{ name: 'a.png', sizeBytes: 100 }] });
    await Transfer.updateOne(
      { _id: started.body.transferId },
      { $set: { uploadExpiresAt: new Date(Date.now() - 1000) } },
    );
    expect(await runCleanup()).toMatchObject({ transfersAbandoned: 1, transfersPurged: 1 });
    expect((await Transfer.findById(started.body.transferId).lean())?.state).toBe('deleted');
  });

  it('Report abuse emails support with the transfer ID', async () => {
    const sent = await send([{ name: 'a.png', bytes: await pngImage() }]);
    const res = await api()
      .post(`/api/v1/transfers/links/${sent.token}/report`)
      .send({ details: 'Phishing page' });
    expect(res.status).toBe(202);
    const email = await OutboxEvent.findOne({ type: 'email.send' }).lean();
    expect(email?.payload).toMatchObject({ subject: `Abuse report: public transfer ${sent.transferId}` });
    expect((email?.payload as { text: string }).text).toContain('Phishing page');
  });
});
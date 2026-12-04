// File: tests/processing.test.ts

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { PlatformSetting } from '../src/config/platform-setting.model.js';
import { ScannerUnavailableError } from '../src/lib/scanner/index.js';
import { existsInQuarantine, headObject } from '../src/lib/storage/index.js';
import { AssetVersion } from '../src/modules/assets/asset-version.model.js';
import { Asset } from '../src/modules/assets/asset.model.js';
import {
  purgeQuarantinedFiles,
  runMediaJob,
  runScanJob,
  sweepStalledVersions,
} from '../src/modules/assets/processing.service.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { OutboxEvent } from '../src/modules/outbox/outbox.model.js';
import { Workspace } from '../src/modules/workspaces/workspace.model.js';
import { closeQueues } from '../src/queues/queues.js';
import { versionJobState, type VersionJobData } from '../src/queues/version-jobs.js';

import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { startFakeClamd, type FakeClamd } from './helpers/fake-clamd.js';
import { addMember, makeUser, makeWorkspace, type TestUser } from './helpers/factories.js';
import {
  animatedGif,
  corruptMp4,
  EICAR,
  ffmpegAvailable,
  noisyPng,
  onePagePdf,
  pngImage,
  psdFile,
  realMp4,
  storedZip,
} from './helpers/fixtures.js';
import { ensureTestBucket } from './helpers/storage.js';

const app = createApp({ healthChecks: {} });
const api = () => request(app);
const realClamd = process.env.TEST_REAL_CLAMD === '1';
let clamd: FakeClamd | null = null;

beforeAll(async () => {
  await connectTestServices();
  await ensureTestBucket();
  if (!realClamd) clamd = await startFakeClamd(Number(process.env.CLAMAV_PORT));
});
beforeEach(async () => {
  await resetTestData();
  cfg.reset();
  clamd?.reset();
});
afterAll(async () => {
  await clamd?.close();
  await closeQueues();
  await disconnectTestServices();
});

async function setup() {
  const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
  const base = `/api/v1/w/${workspace.slug}`;
  const project = await api()
    .post(`${base}/projects`)
    .set(owner.auth)
    .send({ name: 'Launch', clientName: 'Acme' });
  return { workspace, owner, base, projectId: project.body.project.id as string };
}

/** Uploads through the real API (P-21), so the version starts exactly as in production. */
async function upload(base: string, user: TestUser, projectId: string, fileName: string, bytes: Buffer) {
  const workspaceId = (await Workspace.findOne({ slug: base.split('/').pop() }).lean())!._id;
  const started = await api()
    .post(`${base}/uploads`)
    .set(user.auth)
    .send({ projectId, fileName, sizeBytes: bytes.length });
  if (started.status !== 201) throw new Error(JSON.stringify(started.body));
  const { session, parts } = started.body as {
    session: { sessionId: string; partSize: number };
    parts: { partNumber: number; url: string }[];
  };
  for (const part of parts) {
    const body = bytes.subarray((part.partNumber - 1) * session.partSize, part.partNumber * session.partSize);
    const res = await fetch(part.url, { method: 'PUT', body });
    if (!res.ok) throw new Error(`Part upload failed: ${res.status}`);
  }
  const done = await api().post(`${base}/uploads/${session.sessionId}/complete`).set(user.auth);
  if (done.status !== 200) throw new Error(JSON.stringify(done.body));
  const data: VersionJobData = {
    workspaceId,
    assetId: done.body.asset.id as string,
    versionId: done.body.version.id as string,
  };
  return data;
}

const versionOf = (data: VersionJobData) =>
  AssetVersion.findOne({ workspaceId: data.workspaceId, _id: data.versionId }).lean();
const setVersion = (data: VersionJobData, set: Record<string, unknown>) =>
  AssetVersion.updateOne({ workspaceId: data.workspaceId, _id: data.versionId }, { $set: set });
const storageUsed = async (workspaceId: string) =>
  (await Workspace.findById(workspaceId).lean())?.storageUsedBytes;

/** Scan, then make previews, the way the two workers do. */
async function processAll(data: VersionJobData) {
  const scan = await runScanJob(data, { final: false });
  const media = scan === 'clean' ? await runMediaJob(data, { final: false }) : null;
  return { scan, media, version: await versionOf(data) };
}

const statusPath = (base: string, d: VersionJobData) => `${base}/assets/${d.assetId}/versions/${d.versionId}`;

describe('P-22 scan and previews', () => {
  it('clean PNG → Available with thumbnail and preview; previews count toward storage', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const png = await pngImage(3000, 2000);
    const data = await upload(base, owner, projectId, 'hero.png', png);

    const { scan, media, version } = await processAll(data);
    expect(scan).toBe('clean');
    expect(media).toBe('available');
    expect(version).toMatchObject({ processingState: 'available', media: { width: 3000, height: 2000 } });
    expect(version?.previewKeys?.thumbnail).toBeTruthy();
    expect(version?.previewKeys?.preview).toBeTruthy();
    expect(version?.derivedBytes).toBeGreaterThan(0);
    expect(version?.countedBytes).toBe(png.length + (version?.derivedBytes ?? 0));
    expect(await storageUsed(workspace._id)).toBe(version?.countedBytes);
    expect(
      (await Asset.findOne({ workspaceId: data.workspaceId, _id: data.assetId }).lean())?.currentVersionId,
    ).toBe(data.versionId);

    const res = await api().get(statusPath(base, data)).set(owner.auth);
    expect(res.status).toBe(200);
    expect(res.body.version).toMatchObject({ processingState: 'available', notice: null, isCurrent: true });
    const thumb = await fetch(res.body.version.urls.thumbnail as string);
    expect(thumb.status).toBe(200);
    const meta = await (await import('sharp')).default(Buffer.from(await thumb.arrayBuffer())).metadata();
    expect(meta.format).toBe('webp');
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBe(cfg.get('CFG-35').thumbnailPx);
  });

  it('shows PC-04 and no preview addresses while processing (BR-22.1)', async () => {
    const { owner, base, projectId } = await setup();
    const data = await upload(base, owner, projectId, 'hero.png', await pngImage());
    await runScanJob(data, { final: false });

    const res = await api().get(statusPath(base, data)).set(owner.auth);
    expect(res.body.version).toMatchObject({
      processingState: 'processing',
      urls: null,
      notice: { messageId: 'PC-04', message: 'Preparing preview…' },
    });
  });

  it('AC-22.1 infected ZIP → Blocked: quarantined, storage freed, audit, email to uploader and managers', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const admin = await makeUser();
    await addMember(workspace._id, admin, 'admin');
    const uploader = await makeUser();
    await addMember(workspace._id, uploader, 'member');
    const zip = storedZip([
      { name: 'readme.txt', data: Buffer.from('hello') },
      { name: 'eicar.com', data: EICAR },
    ]);
    const data = await upload(base, uploader, projectId, 'assets.zip', zip);
    expect(await storageUsed(workspace._id)).toBe(zip.length);

    const { scan, version } = await processAll(data);
    expect(scan).toBe('blocked');
    expect(version).toMatchObject({ processingState: 'blocked', countedBytes: 0 });
    expect(version?.threatName).toMatch(/eicar/i);
    expect(version?.blockedAt).toBeInstanceOf(Date);
    expect(await headObject(version!.storageKey)).toBeNull();
    expect(await existsInQuarantine(version!.storageKey)).toBe(true);
    expect(await storageUsed(workspace._id)).toBe(0);

    const audit = await AuditLog.findOne({ action: 'FILE_BLOCKED', entityId: data.versionId }).lean();
    expect(audit?.metadata).toMatchObject({ fileName: 'assets.zip' });
    const emails = await OutboxEvent.find({ type: 'email.send' }).lean();
    const recipients = emails.map((e) => (e.payload as { to: string }).to).sort();
    expect(recipients).toEqual([owner.email, admin.email, uploader.email].sort());
    expect((emails[0]?.payload as { text: string }).text).toContain('assets.zip failed the security check');

    const res = await api().get(statusPath(base, data)).set(owner.auth);
    expect(res.body.version).toMatchObject({
      processingState: 'blocked',
      urls: null,
      notice: { messageId: 'PC-01' },
    });

    // Blocked files can't be retried (P-23).
    const retry = await api()
      .post(`${statusPath(base, data)}/retry-scan`)
      .set(owner.auth);
    expect(retry.status).toBe(409);
    expect(retry.body.messageId).toBe('PC-01');
  });

  it('a crash after quarantining is finished by the next run (file only in quarantine)', async () => {
    if (realClamd) return;
    const { base, owner, projectId } = await setup();
    const data = await upload(
      base,
      owner,
      projectId,
      'pack.zip',
      storedZip([{ name: 'e.com', data: EICAR }]),
    );
    const version = await versionOf(data);
    const { moveToQuarantine } = await import('../src/lib/storage/index.js');
    await moveToQuarantine(version!.storageKey);

    expect(await runScanJob(data, { final: false })).toBe('blocked');
    expect((await versionOf(data))?.processingState).toBe('blocked');
  });

  it('scanner trouble is retried, and ends Scan failed on the last attempt (P-22 step 4)', async () => {
    if (realClamd) return;
    const { owner, base, projectId } = await setup();
    const data = await upload(base, owner, projectId, 'hero.png', await pngImage());
    clamd!.setMode('error');

    await expect(runScanJob(data, { final: false })).rejects.toBeInstanceOf(ScannerUnavailableError);
    expect((await versionOf(data))?.processingState).toBe('scanning');

    expect(await runScanJob(data, { final: true })).toBe('scan_failed');
    expect((await versionOf(data))?.processingState).toBe('scan_failed');

    const res = await api().get(statusPath(base, data)).set(owner.auth);
    expect(res.body.version.notice.messageId).toBe('PC-02');
  });

  it('a scan that takes longer than CFG-32 is a scanner problem (retried)', async () => {
    if (realClamd) return;
    await PlatformSetting.create({ _id: 'CFG-32', value: 1 });
    await cfg.refresh();
    const { owner, base, projectId } = await setup();
    const data = await upload(base, owner, projectId, 'hero.png', await pngImage());
    clamd!.setMode('hang');
    await expect(runScanJob(data, { final: false })).rejects.toBeInstanceOf(ScannerUnavailableError);
  });

  it('BR-22.2 never marks clean what could not be scanned: too large, size limit, encrypted', async () => {
    const { owner, base, projectId } = await setup();
    // Over CLAMAV_STREAM_MAX_MB (1 MB in tests) and not a video.
    const big = await upload(base, owner, projectId, 'big.png', await noisyPng(700, 600));
    expect((await processAll(big)).version).toMatchObject({
      processingState: 'scan_failed',
      processingError: 'too_large_for_scanner',
    });
    if (realClamd) return;

    clamd!.setMode('size-limit');
    const limited = await upload(base, owner, projectId, 'small.png', await pngImage());
    expect((await processAll(limited)).version?.processingState).toBe('scan_failed');

    clamd!.setMode('encrypted');
    const locked = await upload(
      base,
      owner,
      projectId,
      'secret.zip',
      storedZip([{ name: 'a.txt', data: Buffer.from('x') }]),
    );
    const v = (await processAll(locked)).version;
    expect(v?.processingState).toBe('scan_failed');
    expect(v?.processingError).toMatch(/encrypted/);
  });

  it('videos over the stream limit are scanned in overlapping segments; a hit in a later segment blocks', async () => {
    if (realClamd) return;
    const { owner, base, projectId } = await setup();
    const head = corruptMp4(1024);
    const video = Buffer.concat([head, Buffer.alloc(1_600_000, 9), EICAR, Buffer.alloc(200_000, 9)]);
    const data = await upload(base, owner, projectId, 'long.mp4', video);

    expect(await runScanJob(data, { final: false })).toBe('blocked');
    expect(clamd!.scans).toBe(2);
    expect(clamd!.streamSizes[0]).toBe(1024 * 1024);
  });

  it('AC-22.2 corrupt video → Available, no preview (PC-03)', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const bytes = corruptMp4();
    const data = await upload(base, owner, projectId, 'broken.mp4', bytes);
    const { media, version } = await processAll(data);
    expect(media).toBe('available_no_preview');
    expect(version?.processingError).toBeTruthy();
    expect(version?.countedBytes).toBe(bytes.length);
    expect(await storageUsed(workspace._id)).toBe(bytes.length);

    const res = await api().get(statusPath(base, data)).set(owner.auth);
    expect(res.body.version).toMatchObject({
      processingState: 'available_no_preview',
      notice: { messageId: 'PC-03' },
      urls: { thumbnail: null, preview: null, poster: null },
    });
  });

  it.skipIf(!ffmpegAvailable)('real MP4 → poster frame and video details, no transcode', async () => {
    const { owner, base, projectId } = await setup();
    const data = await upload(base, owner, projectId, 'clip.mp4', realMp4(2));
    const { media, version } = await processAll(data);
    expect(media).toBe('available');
    expect(version?.media).toMatchObject({ width: 320, height: 240, codec: 'h264', frameRate: 25 });
    expect(version?.media?.durationSec).toBeCloseTo(2, 0);
    expect(version?.previewKeys?.poster).toBeTruthy();
    expect(version?.previewKeys?.thumbnail).toBeTruthy();
    expect(version?.previewKeys?.preview).toBeNull();
  });

  it('PDF → first page as thumbnail and preview, page count kept', async () => {
    const { owner, base, projectId } = await setup();
    const data = await upload(base, owner, projectId, 'brief.pdf', onePagePdf(3));
    const { media, version } = await processAll(data);
    expect(media).toBe('available');
    expect(version?.media?.pages).toBe(3);
    expect(version?.previewKeys?.thumbnail).toBeTruthy();
  });

  it('animated GIF keeps its animation in the preview', async () => {
    const { owner, base, projectId } = await setup();
    const data = await upload(base, owner, projectId, 'loop.gif', await animatedGif());
    const { version } = await processAll(data);
    expect(version?.processingState).toBe('available');
    const { readObject } = await import('../src/lib/storage/index.js');
    const sharp = (await import('sharp')).default;
    const preview = await readObject(version!.previewKeys!.preview!);
    expect((await sharp(preview, { animated: true }).metadata()).pages).toBe(3);
  });

  it('PSD → Available, no preview, and retry-preview is refused (PC-03)', async () => {
    const { owner, base, projectId } = await setup();
    const data = await upload(base, owner, projectId, 'layout.psd', psdFile());
    const { media, version } = await processAll(data);
    expect(media).toBe('available_no_preview');
    expect(version?.processingError).toBeNull();

    const res = await api().get(statusPath(base, data)).set(owner.auth);
    expect(res.body.version).toMatchObject({ hasPreviewType: false, notice: { messageId: 'PC-03' } });
    const retry = await api()
      .post(`${statusPath(base, data)}/retry-preview`)
      .set(owner.auth);
    expect(retry.status).toBe(409);
    expect(retry.body.messageId).toBe('PC-03');
  });

  it('AC-22.3 running a job twice changes nothing the second time', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const data = await upload(base, owner, projectId, 'hero.png', await pngImage());
    await processAll(data);
    const used = await storageUsed(workspace._id);
    const before = await versionOf(data);

    expect(await runScanJob(data, { final: false })).toBe('skipped');
    expect(await runMediaJob(data, { final: false })).toBe('skipped');
    expect(await storageUsed(workspace._id)).toBe(used);
    expect((await versionOf(data))?.updatedAt).toEqual(before?.updatedAt);
  });
});

describe('P-23 retry scan / preview', () => {
  async function failedScan() {
    const ctx = await setup();
    const data = await upload(ctx.base, ctx.owner, ctx.projectId, 'hero.png', await pngImage());
    await setVersion(data, { processingState: 'scan_failed', processingError: 'x' });
    return { ...ctx, data };
  }

  it('AC-23.1 two quick retries queue one job; the second sees PC-07', async () => {
    const { owner, base, data } = await failedScan();
    const [a, b] = await Promise.all([
      api()
        .post(`${statusPath(base, data)}/retry-scan`)
        .set(owner.auth),
      api()
        .post(`${statusPath(base, data)}/retry-scan`)
        .set(owner.auth),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([202, 409]);
    const accepted = a.status === 202 ? a : b;
    const refused = a.status === 202 ? b : a;
    expect(accepted.body.notice).toMatchObject({
      messageId: 'PC-06',
      message: 'Check restarted for hero.png.',
    });
    expect(accepted.body.version.processingState).toBe('scanning');
    expect(refused.body.messageId).toBe('PC-07');

    expect(await versionJobState('scan', data.versionId)).toBe('waiting');
    expect(await AuditLog.countDocuments({ action: 'PROCESSING_RETRIED' })).toBe(1);

    // The retried scan runs normally.
    expect(await runScanJob(data, { final: false })).toBe('clean');
  });

  it('retry-preview after a failed preview queues the preview job; scan_failed needs the scan first', async () => {
    const { owner, base, data } = await failedScan();
    const early = await api()
      .post(`${statusPath(base, data)}/retry-preview`)
      .set(owner.auth);
    expect(early.status).toBe(409);
    expect(early.body.messageId).toBe('PC-02');

    await setVersion(data, { processingState: 'available_no_preview', processingError: 'ffmpeg timed out' });
    const res = await api()
      .post(`${statusPath(base, data)}/retry-preview`)
      .set(owner.auth);
    expect(res.status).toBe(202);
    expect(await versionJobState('process', data.versionId)).toBe('waiting');
    expect(await runMediaJob(data, { final: false })).toBe('available');

    const again = await api()
      .post(`${statusPath(base, data)}/retry-preview`)
      .set(owner.auth);
    expect(again.status).toBe(200);
    expect(again.body.notice).toBeNull();
  });

  it('Members may retry only their own uploads', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const uploader = await makeUser();
    const other = await makeUser();
    await addMember(workspace._id, uploader, 'member');
    await addMember(workspace._id, other, 'member');
    const data = await upload(base, uploader, projectId, 'hero.png', await pngImage());
    await setVersion(data, { processingState: 'scan_failed' });

    expect(
      (
        await api()
          .post(`${statusPath(base, data)}/retry-scan`)
          .set(other.auth)
      ).status,
    ).toBe(403);
    expect(
      (
        await api()
          .post(`${statusPath(base, data)}/retry-scan`)
          .set(uploader.auth)
      ).status,
    ).toBe(202);
    void owner;
  });

  it('other workspaces get 404', async () => {
    const { base, data } = await failedScan();
    const stranger = await makeWorkspace();
    const res = await api()
      .get(`/api/v1/w/${stranger.workspace.slug}/assets/${data.assetId}/versions/${data.versionId}`)
      .set(stranger.owner.auth);
    expect(res.status).toBe(404);
    void base;
  });
});

describe('clean-up (CFG-77)', () => {
  it('re-queues a version stuck mid-scan with no job (AC-22.3 safety net)', async () => {
    const { owner, base, projectId } = await setup();
    const data = await upload(base, owner, projectId, 'hero.png', await pngImage());
    const old = new Date(Date.now() - 2 * 3600_000);
    await AssetVersion.collection.updateOne(
      { _id: data.versionId as never },
      { $set: { processingState: 'scanning', updatedAt: old } },
    );

    expect(await sweepStalledVersions()).toEqual({ requeued: 1, finalized: 0 });
    expect(await versionJobState('scan', data.versionId)).toBe('waiting');
    expect(await sweepStalledVersions()).toEqual({ requeued: 0, finalized: 0 });
  });

  it('deletes quarantined files after CFG-36', async () => {
    const { owner, base, projectId } = await setup();
    const data = await upload(
      base,
      owner,
      projectId,
      'pack.zip',
      storedZip([{ name: 'e.com', data: EICAR }]),
    );
    await processAll(data);
    const version = await versionOf(data);
    expect(await purgeQuarantinedFiles()).toBe(0);

    await setVersion(data, { blockedAt: new Date(Date.now() - 31 * 86400_000) });
    expect(await purgeQuarantinedFiles()).toBe(1);
    expect(await existsInQuarantine(version!.storageKey)).toBe(false);
    expect((await versionOf(data))?.quarantineKey).toBeNull();
  });
});
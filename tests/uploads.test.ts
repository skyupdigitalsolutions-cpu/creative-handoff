// File: tests/uploads.test.ts

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { PlatformSetting } from '../src/config/platform-setting.model.js';
import { headObject } from '../src/lib/storage/index.js';
import { AssetVersion } from '../src/modules/assets/asset-version.model.js';
import { Asset } from '../src/modules/assets/asset.model.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { OutboxEvent } from '../src/modules/outbox/outbox.model.js';
import { UploadSession } from '../src/modules/uploads/upload-session.model.js';
import { Workspace } from '../src/modules/workspaces/workspace.model.js';
import { runCleanup } from '../src/workers/cleanup.worker.js';
import { closeQueues } from '../src/queues/queues.js';

import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { addMember, makeUser, makeWorkspace, type TestUser } from './helpers/factories.js';
import { ensureTestBucket } from './helpers/storage.js';

const app = createApp({ healthChecks: {} });
const api = () => request(app);
const GB = 1024 ** 3;

/** Tiny but real file contents, so the real-type check (FF-11) passes. */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(500, 1),
]);
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(500, 2)]);
const mp4 = (size: number) => {
  const buf = Buffer.alloc(size, 3);
  buf.write('ftypisom', 4, 'latin1');
  return buf;
};

beforeAll(async () => {
  await connectTestServices();
  await ensureTestBucket();
});
beforeEach(async () => {
  await resetTestData();
  cfg.reset();
});
afterAll(async () => {
  await closeQueues();
  await disconnectTestServices();
});

interface Started {
  session: { sessionId: string; partCount: number; partSize: number };
  parts: { partNumber: number; url: string }[];
}

async function setup(planCode: 'free' | 'pro' = 'pro') {
  const { workspace, owner } = await makeWorkspace({ planCode });
  const base = `/api/v1/w/${workspace.slug}`;
  const project = await api()
    .post(`${base}/projects`)
    .set(owner.auth)
    .send({ name: 'Diwali Reels', clientName: 'Tanishq' });
  return { workspace, owner, base, projectId: project.body.project.id as string };
}

function start(
  base: string,
  user: TestUser,
  projectId: string,
  fileName: string,
  sizeBytes: number,
  extra = {},
) {
  return api()
    .post(`${base}/uploads`)
    .set(user.auth)
    .send({ projectId, fileName, sizeBytes, ...extra });
}

/** PUT one part straight to storage, as the browser does. */
async function putPart(url: string, bytes: Buffer): Promise<string> {
  const res = await fetch(url, { method: 'PUT', body: bytes });
  if (!res.ok) throw new Error(`Part upload failed: ${res.status} ${await res.text()}`);
  return res.headers.get('etag') ?? '';
}

async function uploadAll(started: Started, bytes: Buffer): Promise<void> {
  const { partSize } = started.session;
  for (const part of started.parts) {
    await putPart(part.url, bytes.subarray((part.partNumber - 1) * partSize, part.partNumber * partSize));
  }
}

async function uploadFile(base: string, user: TestUser, projectId: string, fileName: string, bytes: Buffer) {
  const started = await start(base, user, projectId, fileName, bytes.length);
  if (started.status !== 201) throw new Error(JSON.stringify(started.body));
  await uploadAll(started.body as Started, bytes);
  const sessionId = (started.body as Started).session.sessionId;
  return { sessionId, complete: () => api().post(`${base}/uploads/${sessionId}/complete`).set(user.auth) };
}

async function storageOf(workspaceId: string) {
  const ws = await Workspace.findById(workspaceId).lean();
  return { used: ws?.storageUsedBytes ?? -1, reserved: ws?.storageReservedBytes ?? -1 };
}

describe('P-21 upload a file', () => {
  it('uploads straight to storage, creates the asset and V1, moves the reservation to used, queues the scan', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const { sessionId, complete } = await uploadFile(base, owner, projectId, 'banner_v1.final.png', PNG);
    expect(await storageOf(workspace._id)).toEqual({ used: 0, reserved: PNG.length });

    const res = await complete();
    expect(res.status).toBe(200);
    expect(res.body.asset).toMatchObject({ name: 'banner_v1.final', projectId });
    expect(res.body.version).toMatchObject({ number: 1, processingState: 'uploaded' });
    expect(await storageOf(workspace._id)).toEqual({ used: PNG.length, reserved: 0 });

    const version = await AssetVersion.findOne({
      workspaceId: workspace._id,
      _id: res.body.version.id,
    }).lean();
    expect(version?.storageKey).toMatch(new RegExp(`^ws/${workspace._id}/assets/${res.body.asset.id}/v1/`));
    expect(version?.storageKey).not.toContain('banner');
    expect(await headObject(version?.storageKey ?? '')).toMatchObject({ size: PNG.length });
    expect(
      await OutboxEvent.countDocuments({ type: 'asset.scan', 'payload.versionId': res.body.version.id }),
    ).toBe(1);
    expect(await AuditLog.countDocuments({ action: 'ASSET_UPLOADED' })).toBe(1);

    // Completing again (refresh while Finishing) returns the same asset, never a second one.
    const again = await complete();
    expect(again.body.asset.id).toBe(res.body.asset.id);
    expect(await Asset.countDocuments({ workspaceId: workspace._id })).toBe(1);
    expect((await UploadSession.findOne({ workspaceId: workspace._id, _id: sessionId }).lean())?.state).toBe(
      'completed',
    );
  });

  it('AC-21.2: resumes a multi-part upload by sending only the missing parts', async () => {
    const { owner, base, projectId } = await setup();
    const partSize = cfg.get('CFG-27');
    const bytes = mp4(partSize + 1000); // two parts
    const started = (await start(base, owner, projectId, 'reel_30s.mp4', bytes.length)).body as Started;
    expect(started.session.partCount).toBe(2);
    await putPart(started.parts[0]?.url ?? '', bytes.subarray(0, partSize));

    // "Tab closed and reopened": the status says which parts arrived; ask only for the rest.
    const status = await api().get(`${base}/uploads/${started.session.sessionId}`).set(owner.auth);
    expect(status.body.uploadedParts).toEqual([1]);
    const renewed = await api()
      .post(`${base}/uploads/${started.session.sessionId}/part-urls`)
      .set(owner.auth)
      .send({});
    const renewedParts = (renewed.body as { parts: { partNumber: number; url: string }[] }).parts;
    expect(renewedParts.map((p) => p.partNumber)).toEqual([2]);
    await putPart(renewedParts[0]?.url ?? '', bytes.subarray(partSize));

    const done = await api().post(`${base}/uploads/${started.session.sessionId}/complete`).set(owner.auth);
    expect(done.status).toBe(200);
    expect(done.body.asset.name).toBe('reel_30s');
  });

  it('refuses to complete with a missing part (UP-06) and keeps the session open', async () => {
    const { owner, base, projectId } = await setup();
    const partSize = cfg.get('CFG-27');
    const started = (await start(base, owner, projectId, 'cut.mp4', partSize + 10)).body as Started;
    await putPart(started.parts[0]?.url ?? '', mp4(partSize));
    const res = await api().post(`${base}/uploads/${started.session.sessionId}/complete`).set(owner.auth);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      messageId: 'UP-06',
      message: "cut.mp4 couldn't finish uploading. Select Retry to continue from where it stopped.",
    });
    const status = await api().get(`${base}/uploads/${started.session.sessionId}`).set(owner.auth);
    expect(status.body.session.state).toBe('uploading');
  });

  it('AC-21.4: a .png that is really an .exe is refused with FD-17, leaving no asset and no reservation', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const { complete } = await uploadFile(base, owner, projectId, 'innocent.png', EXE);
    const res = await complete();
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ messageId: 'FD-17', field: 'file' });
    expect(res.body.message).toMatch(/^innocent\.png can't be uploaded\. Allowed types: JPG, JPEG, PNG/);
    expect(await Asset.countDocuments({ workspaceId: workspace._id })).toBe(0);
    expect(await storageOf(workspace._id)).toEqual({ used: 0, reserved: 0 });
  });

  it('UP-16 when the stored size differs from the declared size', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const started = (await start(base, owner, projectId, 'short.png', PNG.length + 500)).body as Started;
    await putPart(started.parts[0]?.url ?? '', PNG);
    const res = await api().post(`${base}/uploads/${started.session.sessionId}/complete`).set(owner.auth);
    expect(res.body.message).toBe("short.png didn't arrive complete. Select Retry to upload it again.");
    expect(await storageOf(workspace._id)).toEqual({ used: 0, reserved: 0 });
  });
});

describe('P-21 file rules and limits', () => {
  it('checks type (FD-17), empty (FD-19), plan size (FD-18) and name length (FD-20) before anything is stored', async () => {
    const { owner, base, projectId } = await setup('free');
    expect((await start(base, owner, projectId, 'tool.exe', 100)).body.messageId).toBe('FD-17');
    expect((await start(base, owner, projectId, 'empty.png', 0)).body.messageId).toBe('FD-19');
    const big = await start(base, owner, projectId, 'film.mov', 2 * GB);
    expect(big.body.message).toBe('film.mov is 2 GB. The largest file allowed on your plan is 1 GB.');
    expect((await start(base, owner, projectId, `${'a'.repeat(201)}.png`, 100)).body.messageId).toBe('FD-20');
  });

  it('UP-03 when there is not enough storage left', async () => {
    const { workspace, owner, base, projectId } = await setup('free');
    await Workspace.updateOne({ _id: workspace._id }, { $set: { storageUsedBytes: 5 * GB - 100 } });
    const res = await start(base, owner, projectId, 'one.png', 1000);
    expect(res.status).toBe(422);
    expect(res.body.message).toBe(
      "There isn't enough storage for these files. They need 1,000 B and 100 B is left on your Free plan. Remove files or upgrade.",
    );
  });

  it('AC-21.3: parallel uploads cannot push storage above the plan limit', async () => {
    const { workspace, owner, base, projectId } = await setup('free');
    await Workspace.updateOne({ _id: workspace._id }, { $set: { storageUsedBytes: 5 * GB - 1500 } });
    const results = await Promise.all([1, 2, 3].map((n) => start(base, owner, projectId, `f${n}.png`, 1000)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect((await storageOf(workspace._id)).reserved).toBe(1000);
  });

  it('UP-02 beyond CFG-26 open uploads at a time', async () => {
    const { owner, base, projectId } = await setup();
    await PlatformSetting.create({ _id: 'CFG-26', value: 2 });
    await cfg.refresh();
    await start(base, owner, projectId, 'a.png', 100);
    await start(base, owner, projectId, 'b.png', 100);
    const third = await start(base, owner, projectId, 'c.png', 100);
    expect(third.status).toBe(429);
    expect(third.body.message).toBe('You can upload up to 2 files at a time. 1 files were not added.');
  });

  it('needs an Active project in this workspace and a folder in that project', async () => {
    const { workspace, owner, base, projectId } = await setup();
    await api().post(`${base}/projects/${projectId}/archive`).set(owner.auth);
    expect((await start(base, owner, projectId, 'a.png', 100)).body.messageId).toBe('PR-02');
    expect((await storageOf(workspace._id)).reserved).toBe(0);
    await api().post(`${base}/projects/${projectId}/unarchive`).set(owner.auth);
    const noFolder = await start(base, owner, projectId, 'a.png', 100, {
      folderId: 'fld_AAAAAAAAAAAAAAAAAAAAAA',
    });
    expect(noFolder.status).toBe(404);
  });
});

describe('P-21 failure and recovery', () => {
  it('UP-12 when the project is archived while uploading; storage is released', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const { complete } = await uploadFile(base, owner, projectId, 'late.png', PNG);
    await api().post(`${base}/projects/${projectId}/archive`).set(owner.auth);
    const res = await complete();
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(
      "This project was archived or deleted while you were uploading, so late.png wasn't saved.",
    );
    expect(await storageOf(workspace._id)).toEqual({ used: 0, reserved: 0 });
  });

  it('cancel (UP-13) discards the upload and releases storage', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const started = (await start(base, owner, projectId, 'nope.png', 500)).body as Started;
    expect((await api().delete(`${base}/uploads/${started.session.sessionId}`).set(owner.auth)).status).toBe(
      204,
    );
    expect(await storageOf(workspace._id)).toEqual({ used: 0, reserved: 0 });
    expect((await UploadSession.findOne({ workspaceId: workspace._id }).lean())?.state).toBe('aborted');
  });

  it('BR-21.6: the clean-up job expires sessions after CFG-30; they then answer UP-10', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const started = (await start(base, owner, projectId, 'old.png', 500)).body as Started;
    await UploadSession.updateOne(
      { workspaceId: workspace._id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    expect((await runCleanup()).uploadsExpired).toBe(1);
    expect(await storageOf(workspace._id)).toEqual({ used: 0, reserved: 0 });
    const res = await api()
      .post(`${base}/uploads/${started.session.sessionId}/part-urls`)
      .set(owner.auth)
      .send({});
    expect(res.status).toBe(410);
    expect(res.body.message).toBe('The upload of old.png expired after 24 hours. Please upload it again.');
  });

  it("lists my unfinished uploads (UP-08); other people's sessions are not found", async () => {
    const { workspace, owner, base, projectId } = await setup();
    const other = await makeUser();
    await addMember(workspace._id, other, 'member');
    const started = (
      await start(base, owner, projectId, 'mine.png', 500, { fileLastModified: 1_700_000_000_000 })
    ).body as Started;

    const mine = await api().get(`${base}/uploads`).set(owner.auth);
    expect(mine.body.notice.message).toBe(
      "1 uploads didn't finish. Select the same files again to resume them, or discard them.",
    );
    expect(mine.body.sessions[0]).toMatchObject({
      fileName: 'mine.png',
      fileLastModified: 1_700_000_000_000,
    });

    expect((await api().get(`${base}/uploads/${started.session.sessionId}`).set(other.auth)).status).toBe(
      404,
    );
  });

  it('UP-14 for the Owner when storage passes CFG-64', async () => {
    const { workspace, owner, base, projectId } = await setup('free');
    await Workspace.updateOne({ _id: workspace._id }, { $set: { storageUsedBytes: Math.floor(4.6 * GB) } });
    const { complete } = await uploadFile(base, owner, projectId, 'full.png', PNG);
    const res = await complete();
    expect(res.body.storageNotice).toMatchObject({
      messageId: 'UP-14',
      message: 'Your workspace has used 92% of its 5 GB storage. Upgrade or remove files to keep uploading.',
    });
  });
});

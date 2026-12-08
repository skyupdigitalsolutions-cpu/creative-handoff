// File: tests/library.test.ts

import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { PlatformSetting } from '../src/config/platform-setting.model.js';
import { headObject, presignGetObject } from '../src/lib/storage/index.js';
import { AssetVersion } from '../src/modules/assets/asset-version.model.js';
import { Asset } from '../src/modules/assets/asset.model.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { Project } from '../src/modules/projects/project.model.js';
import { Workspace } from '../src/modules/workspaces/workspace.model.js';
import { closeQueues } from '../src/queues/queues.js';
import { runCleanup } from '../src/workers/cleanup.worker.js';

import { processVersion, uploadAsset } from './helpers/assets.js';
import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { startFakeClamd, type FakeClamd } from './helpers/fake-clamd.js';
import { addMember, makeUser, makeWorkspace, type TestUser } from './helpers/factories.js';
import { corruptMp4, onePagePdf, pngImage, psdFile } from './helpers/fixtures.js';
import { ensureTestBucket } from './helpers/storage.js';

const app = createApp({ healthChecks: {} });
const api = () => request(app);
let clamd: FakeClamd | null = null;

beforeAll(async () => {
  await connectTestServices();
  await ensureTestBucket();
  if (process.env.TEST_REAL_CLAMD !== '1') clamd = await startFakeClamd(Number(process.env.CLAMAV_PORT));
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

async function setup(planCode: 'free' | 'pro' = 'pro') {
  const { workspace, owner } = await makeWorkspace({ planCode });
  const base = `/api/v1/w/${workspace.slug}`;
  const project = await api()
    .post(`${base}/projects`)
    .set(owner.auth)
    .send({ name: 'Launch', clientName: 'Acme' });
  return { workspace, owner, base, projectId: project.body.project.id as string };
}

async function addAsset(
  base: string,
  user: TestUser,
  projectId: string,
  fileName: string,
  bytes: Buffer,
  folderId?: string,
) {
  const data = await uploadAsset(app, base, user, projectId, fileName, bytes, folderId);
  await processVersion(data);
  return data;
}

const setCfg = async (id: string, value: unknown) => {
  await PlatformSetting.create({ _id: id, value });
  await cfg.refresh();
};

describe('P-24 library', () => {
  it('AL-01 for an empty project, then cards with thumbnail, version label and kind', async () => {
    const { owner, base, projectId } = await setup();
    const empty = await api().get(`${base}/projects/${projectId}/assets`).set(owner.auth);
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ items: [], empty: 'AL-01', notice: { messageId: 'AL-01' } });

    await addAsset(base, owner, projectId, 'hero-banner.png', await pngImage());
    const res = await api().get(`${base}/projects/${projectId}/assets`).set(owner.auth);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({
      name: 'hero-banner',
      fileKind: 'image',
      latestVersion: { number: 1, label: 'V1', processingState: 'available' },
      uploadedBy: { id: owner.id },
    });
    expect((await fetch(res.body.items[0].thumbnailUrl as string)).status).toBe(200);
  });

  it('filters by kind, processing state and folder; AL-02 when nothing matches', async () => {
    const { owner, base, projectId } = await setup();
    const folder = await api()
      .post(`${base}/projects/${projectId}/folders`)
      .set(owner.auth)
      .send({ name: 'Social' });
    await addAsset(base, owner, projectId, 'a.png', await pngImage(), folder.body.id as string);
    await addAsset(base, owner, projectId, 'b.pdf', onePagePdf());
    await addAsset(base, owner, projectId, 'c.psd', psdFile());
    await addAsset(base, owner, projectId, 'd.mp4', corruptMp4());
    const list = (query: string) =>
      api().get(`${base}/projects/${projectId}/assets?${query}`).set(owner.auth);

    const names = (res: request.Response) => (res.body.items as { name: string }[]).map((i) => i.name).sort();
    expect(names(await list('kind=pdf,source'))).toEqual(['b', 'c']);
    expect(names(await list('processingState=available_no_preview'))).toEqual(['c', 'd']);
    expect(names(await list('folderId=root'))).toEqual(['b', 'c', 'd']);
    expect(names(await list(`folderId=${folder.body.id as string}`))).toEqual(['a']);

    const none = await list('kind=video&processingState=available');
    expect(none.body).toMatchObject({ items: [], empty: 'AL-02' });
  });

  it('searches name, original file name and tag names; % and quotes are plain text (AC-24.3)', async () => {
    const { owner, base, projectId } = await setup();
    const a = await addAsset(base, owner, projectId, 'diwali_story.png', await pngImage());
    await addAsset(base, owner, projectId, 'summer.png', await pngImage());
    await api()
      .patch(`${base}/assets/${a.assetId}`)
      .set(owner.auth)
      .send({
        rev: (await Asset.findOne({ workspaceId: a.workspaceId, _id: a.assetId }).lean())!.rev,
        name: 'Festival hero',
      });
    const b = (await Asset.findOne({ workspaceId: a.workspaceId, name: 'summer' }).lean())!;
    await api()
      .post(`${base}/projects/${projectId}/assets/tags`)
      .set(owner.auth)
      .send({ assetIds: [b._id], add: ['Beach Ads'] });

    const search = (q: string) =>
      api().get(`${base}/projects/${projectId}/assets`).query({ q }).set(owner.auth);
    const names = (res: request.Response) => (res.body.items as { name: string }[]).map((i) => i.name);
    expect(names(await search('festival'))).toEqual(['Festival hero']);
    expect((await search('DIWALI_')).body.items).toHaveLength(1); // original file name
    expect(names(await search('beach'))).toEqual(['summer']);
    for (const q of ['%%', '"x', '.*', '\\d+']) {
      const res = await search(q);
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([]);
    }
    const short = await search('a');
    expect(short.status).toBe(400);
    expect(short.body.fields[0]).toMatchObject({ field: 'q', messageId: 'FD-32' });
  });

  it('sorts by name and pages with a cursor without repeats', async () => {
    const { owner, base, projectId } = await setup();
    for (const n of ['delta', 'Alpha', 'charlie', 'bravo', 'echo']) {
      await addAsset(base, owner, projectId, `${n}.png`, await pngImage(100, 80));
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: request.Response = await api()
        .get(`${base}/projects/${projectId}/assets`)
        .query({ sort: 'name', limit: 2, ...(cursor ? { cursor } : {}) })
        .set(owner.auth);
      seen.push(...(res.body.items as { name: string }[]).map((i) => i.name));
      cursor = res.body.nextCursor as string | null;
    } while (cursor);
    expect(seen).toEqual(['Alpha', 'bravo', 'charlie', 'delta', 'echo']);

    const newest = await api().get(`${base}/projects/${projectId}/assets`).set(owner.auth);
    expect(newest.body.items[0].name).toBe('echo');
  });

  it('other workspaces and trashed projects get 404 (BR-24.1)', async () => {
    const { owner, base, projectId } = await setup();
    const stranger = await makeWorkspace();
    const res = await api()
      .get(`/api/v1/w/${stranger.workspace.slug}/projects/${projectId}/assets`)
      .set(stranger.owner.auth);
    expect(res.status).toBe(404);

    await api().post(`${base}/projects/${projectId}/trash`).set(owner.auth).send({ confirmName: 'Launch' });
    expect((await api().get(`${base}/projects/${projectId}/assets`).set(owner.auth)).status).toBe(404);
  });

  it('Asset page: versions, the shown version, and the AL-06 dialog text', async () => {
    const { owner, base, projectId } = await setup();
    const data = await addAsset(base, owner, projectId, 'hero.png', await pngImage());
    const res = await api().get(`${base}/assets/${data.assetId}`).set(owner.auth);
    expect(res.status).toBe(200);
    expect(res.body.asset).toMatchObject({ id: data.assetId, readOnly: false });
    expect(res.body.versions).toEqual([
      expect.objectContaining({ id: data.versionId, label: 'V1', isCurrent: true }),
    ]);
    expect(res.body.shown).toMatchObject({ id: data.versionId, processingState: 'available' });
    expect(res.body.trashConfirmation.message).toBe(
      'Move hero and all its 1 versions to Trash? Review links will stop showing it. You can restore it for 30 days.',
    );
  });
});

describe('P-24 download', () => {
  it('gives a short-lived address with the original file name as an attachment (BR-24.2)', async () => {
    const { owner, base, projectId } = await setup();
    const png = await pngImage();
    const data = await addAsset(base, owner, projectId, 'Diwali ऑफर.png', png);
    const res = await api()
      .post(`${base}/assets/${data.assetId}/versions/${data.versionId}/download`)
      .set(owner.auth);
    expect(res.status).toBe(200);
    expect(res.body.fileName).toBe('Diwali ऑफर.png');

    const file = await fetch(res.body.url as string);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-disposition')).toBe(
      `attachment; filename*=UTF-8''${encodeURIComponent('Diwali ऑफर.png')}`,
    );
    expect(Buffer.from(await file.arrayBuffer()).equals(png)).toBe(true);
    expect(await AuditLog.countDocuments({ action: 'ASSET_DOWNLOADED', entityId: data.versionId })).toBe(1);
  });

  it('AL-03 until the security check passes', async () => {
    const { owner, base, projectId } = await setup();
    const data = await uploadAsset(app, base, owner, projectId, 'hero.png', await pngImage());
    const res = await api()
      .post(`${base}/assets/${data.assetId}/versions/${data.versionId}/download`)
      .set(owner.auth);
    expect(res.status).toBe(409);
    expect(res.body.messageId).toBe('AL-03');
  });

  it('AC-24.2 the address stops working after CFG-31', { timeout: 20_000 }, async () => {
    const { owner, base, projectId } = await setup();
    const data = await addAsset(base, owner, projectId, 'hero.png', await pngImage());
    const res = await api()
      .post(`${base}/assets/${data.assetId}/versions/${data.versionId}/download`)
      .set(owner.auth);
    const ttl = cfg.get('CFG-31').downloadSec;
    expect(res.body.url).toContain(`X-Amz-Expires=${ttl}`);
    expect(new Date(res.body.expiresAt as string).getTime() - Date.now()).toBeLessThanOrEqual(ttl * 1000);

    // The same kind of address with a 1-second life is refused once it has expired. Storage
    // allows a few seconds of clock difference, so wait well past the expiry.
    const version = (await AssetVersion.findOne({
      workspaceId: data.workspaceId,
      _id: data.versionId,
    }).lean())!;
    const short = await presignGetObject(version.storageKey, 1, { downloadName: version.fileName });
    await new Promise((r) => setTimeout(r, 6000));
    expect((await fetch(short)).status).toBe(403);
  });
});

describe('P-27 organise', () => {
  it('rename with the rev check (G-10) and name rules', async () => {
    const { owner, base, projectId } = await setup();
    const data = await addAsset(base, owner, projectId, 'hero.png', await pngImage());
    const rev = (await api().get(`${base}/assets/${data.assetId}`).set(owner.auth)).body.asset.rev as number;

    const ok = await api()
      .patch(`${base}/assets/${data.assetId}`)
      .set(owner.auth)
      .send({ rev, name: '  Hero v2  ' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ asset: { name: 'Hero v2' }, messageId: 'GEN-11' });

    const stale = await api()
      .patch(`${base}/assets/${data.assetId}`)
      .set(owner.auth)
      .send({ rev, name: 'Other' });
    expect(stale.status).toBe(409);
    expect(stale.body.messageId).toBe('GEN-05');

    const blank = await api()
      .patch(`${base}/assets/${data.assetId}`)
      .set(owner.auth)
      .send({ rev: rev + 1, name: '  ' });
    expect(blank.status).toBe(400);
    expect(await AuditLog.countDocuments({ action: 'ASSET_DETAILS_UPDATED' })).toBe(1);
  });

  it("moves to a folder (AL-10) or the root; another project's folder is 404 (AC-27.1)", async () => {
    const { owner, base, projectId } = await setup();
    const other = await api()
      .post(`${base}/projects`)
      .set(owner.auth)
      .send({ name: 'Other', clientName: 'Acme' });
    const otherFolder = await api()
      .post(`${base}/projects/${other.body.project.id}/folders`)
      .set(owner.auth)
      .send({ name: 'Elsewhere' });
    const folder = await api()
      .post(`${base}/projects/${projectId}/folders`)
      .set(owner.auth)
      .send({ name: 'Social' });
    const folderId = folder.body.id as string;
    const a = await addAsset(base, owner, projectId, 'a.png', await pngImage());
    const b = await addAsset(base, owner, projectId, 'b.png', await pngImage());

    const moved = await api()
      .post(`${base}/projects/${projectId}/assets/move`)
      .set(owner.auth)
      .send({ assetIds: [a.assetId, b.assetId], folderId });
    expect(moved.body).toMatchObject({ moved: 2, messageId: 'AL-10', message: '2 assets moved to Social.' });
    expect(await AuditLog.countDocuments({ action: 'ASSET_MOVED' })).toBe(2);

    const cross = await api()
      .post(`${base}/projects/${projectId}/assets/move`)
      .set(owner.auth)
      .send({ assetIds: [a.assetId], folderId: otherFolder.body.id as string });
    expect(cross.status).toBe(404);

    const wrongProject = await api()
      .post(`${base}/projects/${other.body.project.id}/assets/move`)
      .set(owner.auth)
      .send({ assetIds: [a.assetId], folderId: null });
    expect(wrongProject.status).toBe(404);

    const root = await api()
      .post(`${base}/projects/${projectId}/assets/move`)
      .set(owner.auth)
      .send({ assetIds: [a.assetId], folderId: null });
    expect(root.body.message).toBe('1 assets moved to Launch.');

    // The folder holds an asset, so it can't be deleted (PR-11).
    const del = await api().delete(`${base}/projects/${projectId}/folders/${folderId}`).set(owner.auth);
    expect(del.status).toBe(409);
    expect(del.body.messageId).toBe('PR-11');
  });

  it('adds and removes tags; usage counts; FD-25 skips assets over CFG-22; deleting a tag removes it', async () => {
    await setCfg('CFG-22', 2);
    const { workspace, owner, base, projectId } = await setup();
    const a = await addAsset(base, owner, projectId, 'a.png', await pngImage());
    const b = await addAsset(base, owner, projectId, 'b.png', await pngImage());
    const tag = (body: object) =>
      api().post(`${base}/projects/${projectId}/assets/tags`).set(owner.auth).send(body);

    expect(
      (await tag({ assetIds: [a.assetId, b.assetId], add: ['Diwali Sale', 'reels'] })).body,
    ).toMatchObject({
      updated: 2,
      skipped: [],
      messageId: 'GEN-11',
    });
    const over = await tag({ assetIds: [a.assetId], add: ['extra'] });
    expect(over.body).toMatchObject({ updated: 0, skipped: [{ id: a.assetId }], messageId: 'FD-25' });

    // Remove one and add another in one go: stays within the limit.
    expect((await tag({ assetIds: [a.assetId], add: ['extra'], remove: ['reels'] })).body.updated).toBe(1);

    const tags = await api().get(`${base}/tags`).set(owner.auth);
    const usage = Object.fromEntries(
      (tags.body.tags as { name: string; usage: number }[]).map((t) => [t.name, t.usage]),
    );
    expect(usage).toEqual({ 'diwali-sale': 2, extra: 1, reels: 1 });

    const bad = await tag({ assetIds: [a.assetId], add: ['no_underscores'] });
    expect(bad.status).toBe(400);

    const diwali = (tags.body.tags as { id: string; name: string }[]).find((t) => t.name === 'diwali-sale')!;
    await api().delete(`${base}/tags/${diwali.id}`).set(owner.auth);
    const left = await Asset.find({ workspaceId: workspace._id, tagIds: diwali.id }).lean();
    expect(left).toHaveLength(0);
  });

  it('archived projects are read-only (PR-02)', async () => {
    const { owner, base, projectId } = await setup();
    const data = await addAsset(base, owner, projectId, 'a.png', await pngImage());
    await api().post(`${base}/projects/${projectId}/archive`).set(owner.auth);
    const res = await api()
      .post(`${base}/projects/${projectId}/assets/move`)
      .set(owner.auth)
      .send({ assetIds: [data.assetId], folderId: null });
    expect(res.status).toBe(409);
    expect(res.body.messageId).toBe('PR-02');
    expect((await api().delete(`${base}/assets/${data.assetId}`).set(owner.auth)).status).toBe(409);
    // Browsing and downloading still work in an archived project.
    expect((await api().get(`${base}/projects/${projectId}/assets`).set(owner.auth)).body.items).toHaveLength(
      1,
    );
  });
});

describe('P-28 Trash', () => {
  it('trash → hidden, listed in Trash with its date → restore (AL-05, AL-08)', async () => {
    const { owner, base, projectId } = await setup();
    const data = await addAsset(base, owner, projectId, 'hero.png', await pngImage());

    const del = await api().delete(`${base}/assets/${data.assetId}`).set(owner.auth);
    expect(del.status).toBe(200);
    expect(del.body.messageId).toBe('AL-05');
    expect(del.body.message).toMatch(/^hero moved to Trash\. It will be permanently deleted on .+\.$/);

    expect((await api().get(`${base}/assets/${data.assetId}`).set(owner.auth)).status).toBe(404);
    expect((await api().get(`${base}/projects/${projectId}/assets`).set(owner.auth)).body.items).toEqual([]);
    const project = await api().get(`${base}/projects/${projectId}`).set(owner.auth);
    expect(project.body.counts.assets).toBe(0);

    const trash = await api().get(`${base}/trash`).set(owner.auth);
    expect(trash.body.items).toEqual([
      expect.objectContaining({
        type: 'asset',
        id: data.assetId,
        name: 'hero',
        project: { id: projectId, name: 'Launch' },
      }),
    ]);

    const restored = await api().post(`${base}/assets/${data.assetId}/restore`).set(owner.auth);
    expect(restored.body).toMatchObject({ messageId: 'AL-08', message: 'hero restored.' });
    // AC-28.2: everything is back.
    const detail = await api().get(`${base}/assets/${data.assetId}`).set(owner.auth);
    expect(detail.body.versions).toHaveLength(1);
    expect((await api().get(`${base}/projects/${projectId}`).set(owner.auth)).body.counts.assets).toBe(1);
    expect(await AuditLog.countDocuments({ action: { $in: ['ASSET_TRASHED', 'ASSET_RESTORED'] } })).toBe(2);
  });

  it("Members may delete only their own uploads, and can't restore", async () => {
    const { workspace, owner, base, projectId } = await setup();
    const member = await makeUser();
    const other = await makeUser();
    await addMember(workspace._id, member, 'member');
    await addMember(workspace._id, other, 'member');
    const mine = await addAsset(base, member, projectId, 'mine.png', await pngImage());
    const owners = await addAsset(base, owner, projectId, 'owners.png', await pngImage());

    expect((await api().delete(`${base}/assets/${owners.assetId}`).set(member.auth)).status).toBe(403);
    expect((await api().delete(`${base}/assets/${mine.assetId}`).set(other.auth)).status).toBe(403);
    expect((await api().delete(`${base}/assets/${mine.assetId}`).set(member.auth)).status).toBe(200);
    expect((await api().post(`${base}/assets/${mine.assetId}/restore`).set(member.auth)).status).toBe(403);
  });

  it('AL-09 when the project is in Trash', async () => {
    const { owner, base, projectId } = await setup();
    const data = await addAsset(base, owner, projectId, 'hero.png', await pngImage());
    await api().delete(`${base}/assets/${data.assetId}`).set(owner.auth);
    await api().post(`${base}/projects/${projectId}/trash`).set(owner.auth).send({ confirmName: 'Launch' });

    const res = await api().post(`${base}/assets/${data.assetId}/restore`).set(owner.auth);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      messageId: 'AL-09',
      message: 'Restore the project Launch first. This asset belongs to it.',
    });
  });

  it('purge after CFG-18 deletes files and gives the storage back (P-28 step 4)', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const data = await addAsset(base, owner, projectId, 'hero.png', await pngImage());
    const version = (await AssetVersion.findOne({ workspaceId: workspace._id, _id: data.versionId }).lean())!;
    expect((await Workspace.findById(workspace._id).lean())?.storageUsedBytes).toBe(version.countedBytes);

    await api().delete(`${base}/assets/${data.assetId}`).set(owner.auth);
    // BR-28.2: storage still counts while in Trash.
    expect((await Workspace.findById(workspace._id).lean())?.storageUsedBytes).toBe(version.countedBytes);
    expect((await runCleanup()).assetsPurged).toBe(0);

    await Asset.updateOne(
      { workspaceId: workspace._id, _id: data.assetId },
      { $set: { trashedAt: new Date(Date.now() - 31 * 86_400_000) } },
    );
    expect((await runCleanup()).assetsPurged).toBe(1);
    expect(await Asset.countDocuments({ workspaceId: workspace._id })).toBe(0);
    expect(await AssetVersion.countDocuments({ workspaceId: workspace._id })).toBe(0);
    expect(await headObject(version.storageKey)).toBeNull();
    expect(await headObject(version.previewKeys!.thumbnail!)).toBeNull();
    expect((await Workspace.findById(workspace._id).lean())?.storageUsedBytes).toBe(0);
    expect(await AuditLog.countDocuments({ action: 'ASSET_PURGED' })).toBe(1);
  });

  it('purging a project deletes its assets and files too (AC-20.2)', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const data = await addAsset(base, owner, projectId, 'hero.png', await pngImage());
    const version = (await AssetVersion.findOne({ workspaceId: workspace._id, _id: data.versionId }).lean())!;
    await api().post(`${base}/projects/${projectId}/trash`).set(owner.auth).send({ confirmName: 'Launch' });
    await Project.updateOne(
      { workspaceId: workspace._id, _id: projectId },
      { $set: { purgeAt: new Date(Date.now() - 1000) } },
    );

    expect((await runCleanup()).projectsPurged).toBe(1);
    expect(await Asset.countDocuments({ workspaceId: workspace._id })).toBe(0);
    expect(await headObject(version.storageKey)).toBeNull();
    expect((await Workspace.findById(workspace._id).lean())?.storageUsedBytes).toBe(0);
  });
});

describe("Upload limit for files the scanner can't check (decision, Week 2 Day 4)", () => {
  it('refuses non-video files over the 2 GB scan limit at upload start; videos may be larger', async () => {
    const { owner, base, projectId } = await setup();
    const MB = 1024 * 1024;
    const zip = await api()
      .post(`${base}/uploads`)
      .set(owner.auth)
      .send({ projectId, fileName: 'archive.zip', sizeBytes: 2100 * MB });
    expect(zip.status, JSON.stringify(zip.body)).toBe(422);
    expect(zip.body).toMatchObject({ messageId: 'FD-18', field: 'file' });
    expect(zip.body.message).toBe('archive.zip is 2.1 GB. The largest file allowed on your plan is 2 GB.');

    const video = await api()
      .post(`${base}/uploads`)
      .set(owner.auth)
      .send({ projectId, fileName: 'film.mp4', sizeBytes: 3000 * MB });
    expect(video.status, JSON.stringify(video.body)).toBe(201);
  });
});

describe('P-08 workspace logo', () => {
  const image = (size: number, format: 'png' | 'jpeg' | 'webp' = 'png') =>
    sharp({ create: { width: size, height: size, channels: 3, background: '#1a73e8' } })
      .toFormat(format)
      .toBuffer();

  it('uploads a PNG, shows it through a short-lived address, replaces and removes it', async () => {
    const { workspace, owner, base } = await setup();
    const first = await api()
      .put(`${base}/settings/logo`)
      .set(owner.auth)
      .set('Content-Type', 'image/png')
      .send(await image(128));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ messageId: 'GEN-11' });
    expect(first.body.logoKey).toMatch(new RegExp(`^ws/${workspace._id}/branding/logo-.+\\.png$`));
    expect((await fetch(first.body.logoUrl as string)).status).toBe(200);

    const second = await api()
      .put(`${base}/settings/logo`)
      .set(owner.auth)
      .set('Content-Type', 'image/webp')
      .send(await image(96, 'webp'));
    expect(second.body.logoKey).toMatch(/\.webp$/);
    expect(await headObject(first.body.logoKey as string)).toBeNull();

    // The returned rev lets the settings form save afterwards.
    const save = await api()
      .patch(`${base}/settings`)
      .set(owner.auth)
      .send({ rev: second.body.rev, name: 'Renamed' });
    expect(save.status).toBe(200);

    const removed = await api().delete(`${base}/settings/logo`).set(owner.auth);
    expect(removed.body).toMatchObject({ logoKey: null, logoUrl: null });
    expect(await headObject(second.body.logoKey as string)).toBeNull();
  });

  it('FD-21 for too small, SVG, not an image, or over CFG-16; Members get 403', async () => {
    const { workspace, owner, base } = await setup();
    const send = (bytes: Buffer, type = 'image/png', user: TestUser = owner) =>
      api().put(`${base}/settings/logo`).set(user.auth).set('Content-Type', type).send(bytes);

    for (const res of [
      await send(await image(32)),
      await send(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"/>'),
        'image/svg+xml',
      ),
      await send(Buffer.from('not an image at all')),
    ]) {
      expect(res.status).toBe(400);
      expect(res.body.fields[0]).toMatchObject({ field: 'logo', messageId: 'FD-21' });
    }
    await setCfg('CFG-16', 1000);
    expect((await send(await image(400, 'jpeg'))).status).toBe(400);

    const member = await makeUser();
    await addMember(workspace._id, member, 'member');
    expect((await send(await image(128), 'image/png', member)).status).toBe(403);
  });
});
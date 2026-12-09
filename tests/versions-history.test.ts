// File: tests/versions-history.test.ts

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { PlatformSetting } from '../src/config/platform-setting.model.js';
import { headObject } from '../src/lib/storage/index.js';
import { AssetVersion } from '../src/modules/assets/asset-version.model.js';
import { Asset } from '../src/modules/assets/asset.model.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { Workspace } from '../src/modules/workspaces/workspace.model.js';
import { closeQueues } from '../src/queues/queues.js';

import { processVersion, uploadAsset, uploadVersion } from './helpers/assets.js';
import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { startFakeClamd, type FakeClamd } from './helpers/fake-clamd.js';
import { addMember, makeUser, makeWorkspace, type TestUser } from './helpers/factories.js';
import { EICAR, onePagePdf, pngImage } from './helpers/fixtures.js';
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

const setCfg = async (id: string, value: unknown) => {
  await PlatformSetting.create({ _id: id, value });
  await cfg.refresh();
};

async function setup() {
  const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
  const base = `/api/v1/w/${workspace.slug}`;
  const project = await api()
    .post(`${base}/projects`)
    .set(owner.auth)
    .send({ name: 'Diwali Launch', clientName: 'Acme Foods' });
  const projectId = project.body.project.id as string;
  const first = await uploadAsset(app, base, owner, projectId, 'hero.png', await pngImage(120, 90));
  await processVersion(first);
  return { workspace, owner, base, projectId, first };
}

/** Uploads a new version and fails the test with the response if it was refused. */
async function newVersion(
  base: string,
  user: TestUser,
  assetId: string,
  fileName: string,
  bytes: Buffer,
  extra: { confirmKindChange?: boolean; notifyReviewers?: boolean } = {},
) {
  const result = await uploadVersion(app, base, user, assetId, fileName, bytes, extra);
  if ('refused' in result) throw new Error(JSON.stringify(result.refused.body));
  expect(result.complete.status).toBe(200);
  return result;
}

const page = (base: string, user: TestUser, assetId: string) =>
  api().get(`${base}/assets/${assetId}`).set(user.auth);

const history = (
  base: string,
  user: TestUser,
  assetId: string,
  query: Record<string, string | number> = {},
) => api().get(`${base}/assets/${assetId}/history`).query(query).set(user.auth);

async function approveCurrent(workspaceId: string, assetId: string) {
  const asset = await Asset.findOne({ workspaceId, _id: assetId }).lean();
  await AssetVersion.updateOne(
    { workspaceId, _id: asset!.currentVersionId },
    { $set: { reviewState: 'approved' } },
  );
  await Asset.updateOne({ workspaceId, _id: assetId }, { $set: { reviewState: 'approved' } });
}

describe('P-41 upload a new version', () => {
  it('V2 gets the next number with VR-04, stays behind V1 until Available, then V1 is Superseded', async () => {
    const { workspace, owner, base, first } = await setup();
    const { data, complete } = await newVersion(
      base,
      owner,
      first.assetId,
      'hero-final.png',
      await pngImage(140, 90),
    );
    expect(complete.body).toMatchObject({
      isNewVersion: true,
      asset: { id: first.assetId, name: 'hero' },
      version: { number: 2, processingState: 'uploaded' },
      notice: {
        messageId: 'VR-04',
        message: 'V2 of hero uploaded. It becomes the current version once it passes the security check.',
      },
    });

    // P-41 step 6: until V2 is Available, V1 stays current and is what the page shows.
    let res = await page(base, owner, first.assetId);
    expect(res.body.shown.id).toBe(first.versionId);
    expect(
      (res.body.versions as { label: string; isCurrent: boolean }[]).map((v) => [v.label, v.isCurrent]),
    ).toEqual([
      ['V2', false],
      ['V1', true],
    ]);
    expect(res.body.asset.latestVersion).toMatchObject({ label: 'V2', processingState: 'uploaded' });

    await processVersion(data);
    res = await page(base, owner, first.assetId);
    expect(res.body.shown).toMatchObject({
      id: data.versionId,
      number: 2,
      isCurrent: true,
      isSuperseded: false,
    });
    expect(res.body.versions[1]).toMatchObject({ label: 'V1', isCurrent: false, isSuperseded: true });
    const v1 = await api().get(`${base}/assets/${first.assetId}/versions/${first.versionId}`).set(owner.auth);
    expect(v1.body.version ?? v1.body).toMatchObject({ isSuperseded: true });

    // BR-41.1: V1's file is still there; both file names are searchable.
    const old = await AssetVersion.findOne({ workspaceId: workspace._id, _id: first.versionId }).lean();
    expect(await headObject(old!.storageKey)).not.toBeNull();
    const asset = await Asset.findOne({ workspaceId: workspace._id, _id: first.assetId }).lean();
    expect(asset?.fileNames).toEqual(['hero.png', 'hero-final.png']);
    expect(await AuditLog.countDocuments({ action: 'VERSION_UPLOADED' })).toBe(1);
    expect(
      await AuditLog.findOne({ action: 'VERSION_BECAME_CURRENT', 'metadata.number': 2 }).lean(),
    ).toMatchObject({
      actorType: 'system',
      metadata: { previousNumber: 1 },
    });
    // VR-03 is ticked by default.
    expect(
      (await AssetVersion.findOne({ workspaceId: workspace._id, _id: data.versionId }).lean())
        ?.notifyReviewers,
    ).toBe(true);
  });

  it('AC-41.1: V1 approved, V2 uploaded: V2 is In review, V1 keeps its approval', async () => {
    const { workspace, owner, base, projectId, first } = await setup();
    await api()
      .post(`${base}/projects/${projectId}/review-links`)
      .set(owner.auth)
      .send({ targetType: 'assets', assetIds: [first.assetId] });
    await approveCurrent(workspace._id, first.assetId);
    const { data } = await newVersion(base, owner, first.assetId, 'hero2.png', await pngImage(130, 90), {
      notifyReviewers: false,
    });
    // Until V2 is ready the asset is still Approved (BR-41.5 never deletes the approval).
    expect((await page(base, owner, first.assetId)).body.asset.reviewState).toBe('approved');
    await processVersion(data);

    const res = await page(base, owner, first.assetId);
    expect(res.body.asset.reviewState).toBe('in_review');
    expect(
      (res.body.versions as { label: string; reviewState: string }[]).map((v) => [v.label, v.reviewState]),
    ).toEqual([
      ['V2', 'in_review'],
      ['V1', 'approved'],
    ]);
    expect(
      (await AssetVersion.findOne({ workspaceId: workspace._id, _id: data.versionId }).lean())
        ?.notifyReviewers,
    ).toBe(false);
  });

  it('AC-41.2: a Blocked V2 leaves V1 current with VR-07, and reviewers still see V1', async () => {
    const { owner, base, projectId, first } = await setup();
    const created = await api()
      .post(`${base}/projects/${projectId}/review-links`)
      .set(owner.auth)
      .send({ targetType: 'assets', assetIds: [first.assetId] });
    const infected = Buffer.concat([await pngImage(100, 80), EICAR]);
    const { data } = await newVersion(base, owner, first.assetId, 'hero2.png', infected);
    const result = await processVersion(data);
    expect(result.scan).toBe('blocked');

    const res = await page(base, owner, first.assetId);
    expect(res.body.shown.id).toBe(first.versionId);
    expect(res.body.versionNotice).toMatchObject({
      messageId: 'VR-07',
      message:
        "V2 of hero couldn't be used (blocked: file failed the security check). V1 is still the current version.",
    });

    const token = (created.body.url as string).split('/r/')[1]!;
    const agent = request.agent(app);
    await agent.post(`/api/v1/review/${token}/identity`).send({ name: 'Priya Shah', email: 'p@c.in' });
    const viewer = await agent.get(`/api/v1/review/${token}/assets/${first.assetId}`);
    expect(viewer.body.current).toMatchObject({ id: first.versionId, number: 1 });
  });

  it('a lower number finishing later never replaces a higher current version (BR-41.2)', async () => {
    const { owner, base, first } = await setup();
    const v2 = await newVersion(base, owner, first.assetId, 'b.png', await pngImage(110, 90));
    const v3 = await newVersion(base, owner, first.assetId, 'c.png', await pngImage(115, 90));
    expect(v3.complete.body.version.number).toBe(3);
    await processVersion(v3.data);
    await processVersion(v2.data);
    const res = await page(base, owner, first.assetId);
    expect(res.body.shown).toMatchObject({ number: 3, isCurrent: true });
    expect((res.body.versions as { isSuperseded: boolean }[]).map((v) => v.isSuperseded)).toEqual([
      false,
      true,
      true,
    ]);
  });

  it('VR-02 asks first for a different kind of file; once accepted the library kind follows', async () => {
    const { workspace, owner, base, first } = await setup();
    const asked = await uploadVersion(app, base, owner, first.assetId, 'hero.pdf', onePagePdf());
    expect('refused' in asked && asked.refused.status).toBe(409);
    expect('refused' in asked && asked.refused.body).toMatchObject({
      messageId: 'VR-02',
      message:
        'The new file is a PDF, but the current version is a image. Upload it as a new version anyway?',
    });
    const { data } = await newVersion(base, owner, first.assetId, 'hero.pdf', onePagePdf(), {
      confirmKindChange: true,
    });
    await processVersion(data);
    expect((await Asset.findOne({ workspaceId: workspace._id, _id: first.assetId }).lean())?.fileKind).toBe(
      'pdf',
    );
  });

  it('VR-01 at the version limit, also when two uploads finish together; storage goes back', async () => {
    const { workspace, owner, base, first } = await setup();
    await setCfg('CFG-37', 2);
    const bytes = await pngImage(100, 70);
    const start = () =>
      api()
        .post(`${base}/uploads`)
        .set(owner.auth)
        .send({ assetId: first.assetId, fileName: 'x.png', sizeBytes: bytes.length });
    // Two uploads start while the asset has 1 version: both may start, only one can finish.
    const a = await start();
    const b = await start();
    for (const s of [a, b]) {
      for (const part of s.body.parts as { url: string }[])
        await fetch(part.url, { method: 'PUT', body: bytes });
    }
    const done = await api().post(`${base}/uploads/${a.body.session.sessionId}/complete`).set(owner.auth);
    expect(done.status).toBe(200);
    const late = await api().post(`${base}/uploads/${b.body.session.sessionId}/complete`).set(owner.auth);
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({
      messageId: 'VR-01',
      message: 'This asset already has 2 versions, the most allowed. Create a new asset instead.',
    });
    expect(await AssetVersion.countDocuments({ workspaceId: workspace._id, assetId: first.assetId })).toBe(2);
    expect((await Workspace.findById(workspace._id).lean())?.storageReservedBytes).toBe(0);

    const refused = await start();
    expect(refused.body.messageId).toBe('VR-01');
    expect((await page(base, owner, first.assetId)).body.newVersion).toMatchObject({
      allowed: false,
      maxVersions: 2,
      notice: { messageId: 'VR-01' },
    });
  });

  it('Members can upload versions; an asset in Trash or another workspace is 404', async () => {
    const { workspace, owner, base, first } = await setup();
    const member = await makeUser();
    await addMember(workspace._id, member, 'member');
    await newVersion(base, member, first.assetId, 'by-member.png', await pngImage(90, 90));

    const other = await makeWorkspace({ planCode: 'pro' });
    const cross = await uploadVersion(
      app,
      `/api/v1/w/${other.workspace.slug}`,
      other.owner,
      first.assetId,
      'x.png',
      await pngImage(50, 50),
    );
    expect('refused' in cross && cross.refused.status).toBe(404);

    await api().delete(`${base}/assets/${first.assetId}`).set(owner.auth);
    const trashed = await uploadVersion(app, base, owner, first.assetId, 'y.png', await pngImage(50, 50));
    expect('refused' in trashed && trashed.refused.status).toBe(404);
  });
});

describe('P-42 version and approval history', () => {
  type Event = {
    type: string;
    action: string;
    version: { label: string } | null;
    actor: { name: string };
    data: Record<string, unknown>;
    atIst: string;
  };

  it('shows uploads, current changes, processing results and link changes, newest first, in IST', async () => {
    const { owner, base, projectId, first } = await setup();
    const link = await api()
      .post(`${base}/projects/${projectId}/review-links`)
      .set(owner.auth)
      .send({ name: 'Client round 1', targetType: 'assets', assetIds: [first.assetId] });
    const v2 = await newVersion(
      base,
      owner,
      first.assetId,
      'hero2.png',
      Buffer.concat([await pngImage(90, 90), EICAR]),
    );
    await processVersion(v2.data);
    const v3 = await newVersion(base, owner, first.assetId, 'hero3.png', await pngImage(95, 90));
    await processVersion(v3.data);

    const res = await history(base, owner, first.assetId);
    expect(res.status).toBe(200);
    const events = res.body.events as Event[];
    expect(events.map((e) => [e.action, e.version?.label ?? null])).toEqual([
      ['VERSION_BECAME_CURRENT', 'V3'],
      ['VERSION_UPLOADED', 'V3'],
      ['FILE_BLOCKED', 'V2'],
      ['VERSION_UPLOADED', 'V2'],
      ['REVIEW_LINK_CREATED', null],
      ['VERSION_BECAME_CURRENT', 'V1'],
      ['ASSET_UPLOADED', 'V1'],
    ]);
    expect(events[0]!.data).toEqual({ previousNumber: 1 });
    expect(events[1]).toMatchObject({ type: 'version_uploaded', data: { fileName: 'hero3.png' } });
    expect(events[2]).toMatchObject({
      type: 'processing',
      actor: { name: 'System' },
      data: { result: 'blocked' },
    });
    expect(events[4]).toMatchObject({
      type: 'review_link',
      data: { change: 'added', link: { id: link.body.link.id, name: 'Client round 1' } },
    });
    expect(events[6]!.actor.name).toMatch(/^Test User /);
    expect(events[6]!.atIst).toMatch(/^\d{2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} [AP]M$/);
    expect(res.body.notice).toBeNull();
    expect(
      (res.body.versions as { label: string; isCurrent: boolean }[]).map((v) => [v.label, v.isCurrent]),
    ).toEqual([
      ['V3', true],
      ['V2', false],
      ['V1', false],
    ]);

    // Filters: by version, and by event type.
    const byVersion = await history(base, owner, first.assetId, { versionId: v2.data.versionId });
    expect((byVersion.body.events as Event[]).map((e) => e.action)).toEqual([
      'FILE_BLOCKED',
      'VERSION_UPLOADED',
    ]);
    const byType = await history(base, owner, first.assetId, { types: 'version_current,review_link' });
    expect((byType.body.events as Event[]).map((e) => e.action)).toEqual([
      'VERSION_BECAME_CURRENT',
      'REVIEW_LINK_CREATED',
      'VERSION_BECAME_CURRENT',
    ]);

    // Load more: pages don't repeat or skip.
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const p = await history(base, owner, first.assetId, { limit: 3, ...(cursor ? { cursor } : {}) });
      seen.push(...(p.body.events as { id: string }[]).map((e) => e.id));
      cursor = (p.body.nextCursor as string | null) ?? undefined;
    } while (cursor);
    expect(seen).toEqual((events as unknown as { id: string }[]).map((e) => e.id));
  });

  it('HI-01 when nothing matches; links of other assets are not shown; removal is shown', async () => {
    const { owner, base, projectId, first } = await setup();
    const empty = await history(base, owner, first.assetId, { types: 'decision' });
    expect(empty.body).toMatchObject({
      events: [],
      notice: { messageId: 'HI-01', message: 'No activity yet.' },
    });

    const other = await uploadAsset(app, base, owner, projectId, 'other.png', await pngImage(80, 80));
    await processVersion(other);
    await api()
      .post(`${base}/projects/${projectId}/review-links`)
      .set(owner.auth)
      .send({ targetType: 'assets', assetIds: [other.assetId] });
    const link = await api()
      .post(`${base}/projects/${projectId}/review-links`)
      .set(owner.auth)
      .send({ name: 'Both', targetType: 'assets', assetIds: [first.assetId, other.assetId] });
    await api()
      .patch(`${base}/projects/${projectId}/review-links/${link.body.link.id}`)
      .set(owner.auth)
      .send({ rev: link.body.link.rev, removeAssetIds: [first.assetId] });

    const res = await history(base, owner, first.assetId, { types: 'review_link' });
    expect((res.body.events as Event[]).map((e) => e.data.change)).toEqual(['removed', 'added']);
  });

  it('shows details changed after approval and UTM saves, including bulk edit', async () => {
    const { workspace, owner, base, projectId, first } = await setup();
    await approveCurrent(workspace._id, first.assetId);
    const rev = (await Asset.findOne({ workspaceId: workspace._id, _id: first.assetId }).lean())!.rev ?? 0;
    const saved = await api()
      .put(`${base}/assets/${first.assetId}/details`)
      .set(owner.auth)
      .send({ rev, headline: 'Big sale', landingUrl: 'https://brand.in/a', confirmResetApproval: true });
    expect(saved.status).toBe(200);
    await api()
      .post(`${base}/projects/${projectId}/assets/bulk-edit`)
      .set(owner.auth)
      .send({
        rows: [
          {
            assetId: first.assetId,
            rev: saved.body.asset.rev,
            changes: { utm_source: 'facebook', utm_medium: 'cpc', utm_campaign: 'diwali' },
          },
        ],
        confirmWarnings: true,
      });

    const res = await history(base, owner, first.assetId, { types: 'details_reset,utm_saved' });
    const events = res.body.events as Event[];
    expect(events.map((e) => e.type)).toEqual(['utm_saved', 'details_reset']);
    expect(events[0]!.data).toMatchObject({
      source: 'bulk_edit',
      values: { utm_source: 'facebook', utm_campaign: 'diwali' },
      finalUrl: 'https://brand.in/a?utm_source=facebook&utm_medium=cpc&utm_campaign=diwali',
    });
    expect(events[1]).toMatchObject({
      version: { label: 'V1' },
      data: { fields: ['headline', 'landing URL'], newState: 'not_in_review' },
    });
  });

  it('Owner and Admin read history of an asset in Trash; Members get 404', async () => {
    const { workspace, owner, base, first } = await setup();
    const member = await makeUser();
    await addMember(workspace._id, member, 'member');
    expect((await history(base, member, first.assetId)).status).toBe(200);
    await api().delete(`${base}/assets/${first.assetId}`).set(owner.auth);
    expect((await history(base, member, first.assetId)).status).toBe(404);
    const res = await history(base, owner, first.assetId);
    expect(res.body.asset.state).toBe('in_trash');
    expect(
      (await history(base, owner, first.assetId, { versionId: 'ver_AAAAAAAAAAAAAAAAAAAAAA' })).status,
    ).toBe(404);
  });

  it('a version that ends Scan failed is in the history and leaves V1 current', async () => {
    const { owner, base, first } = await setup();
    const v2 = await newVersion(base, owner, first.assetId, 'hero2.png', await pngImage(90, 90));
    clamd?.setMode('error');
    const { runScanJob } = await import('../src/modules/assets/processing.service.js');
    expect(await runScanJob(v2.data, { final: true })).toBe('scan_failed');
    const res = await history(base, owner, first.assetId, { types: 'processing' });
    expect(res.body.events[0]).toMatchObject({ action: 'SCAN_FAILED', version: { label: 'V2' } });
    expect((await page(base, owner, first.assetId)).body.versionNotice.message).toBe(
      "V2 of hero couldn't be used (security check couldn't finish). V1 is still the current version.",
    );
  });
});
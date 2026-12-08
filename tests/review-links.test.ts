// File: tests/review-links.test.ts

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { PlatformSetting } from '../src/config/platform-setting.model.js';
import { AssetVersion } from '../src/modules/assets/asset-version.model.js';
import { Asset } from '../src/modules/assets/asset.model.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { ReviewLink } from '../src/modules/review-links/review-link.model.js';
import { ReviewerSession } from '../src/modules/review-links/reviewer-session.model.js';
import { closeQueues } from '../src/queues/queues.js';
import { startOfIstDay } from '../src/utils/dates.js';
import { runCleanup } from '../src/workers/cleanup.worker.js';

import { processVersion, uploadAsset } from './helpers/assets.js';
import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { startFakeClamd, type FakeClamd } from './helpers/fake-clamd.js';
import { addMember, makeUser, makeWorkspace, type TestUser } from './helpers/factories.js';
import { pngImage } from './helpers/fixtures.js';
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

/** "YYYY-MM-DD" n days from today (IST). */
const dayFromToday = (n: number) =>
  new Date(startOfIstDay().getTime() + 330 * 60_000 + n * 86_400_000).toISOString().slice(0, 10);

async function setup(planCode: 'free' | 'pro' = 'pro') {
  const { workspace, owner } = await makeWorkspace({ planCode });
  const base = `/api/v1/w/${workspace.slug}`;
  const project = await api()
    .post(`${base}/projects`)
    .set(owner.auth)
    .send({ name: 'Launch', clientName: 'Acme' });
  const projectId = project.body.project.id as string;
  return { workspace, owner, base, projectId, links: `${base}/projects/${projectId}/review-links` };
}

async function ready(base: string, user: TestUser, projectId: string, name: string) {
  const data = await uploadAsset(app, base, user, projectId, name, await pngImage(200, 150));
  await processVersion(data);
  return data;
}

const tokenOf = (url: string) => url.split('/r/')[1]!;
const guestPath = (token: string) => `/api/v1/review/${token}`;
const assetState = async (workspaceId: string, assetId: string) =>
  (await Asset.findOne({ workspaceId, _id: assetId }).lean())?.reviewState;

/** A browser: keeps the link's cookies between calls. */
async function joinAs(token: string, name = 'Priya Shah', email = 'priya@client.in') {
  const agent = request.agent(app);
  const res = await agent.post(`${guestPath(token)}/identity`).send({ name, email });
  expect(res.status).toBe(201);
  return agent;
}

describe('P-31 create a review link', () => {
  it('creates an Active link (RL-05) with an ID-free address; shared assets become In review', async () => {
    const { workspace, owner, base, projectId, links } = await setup();
    const a = await ready(base, owner, projectId, 'hero.png');
    const b = await ready(base, owner, projectId, 'story.png');

    const res = await api()
      .post(links)
      .set(owner.auth)
      .set('Idempotency-Key', 'create-1')
      .send({ name: 'Client round 1', targetType: 'assets', assetIds: [a.assetId] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.notices[0]).toMatchObject({ messageId: 'RL-05' });
    expect(res.body.link).toMatchObject({
      name: 'Client round 1',
      state: 'active',
      assetCount: 1,
      allowDownload: false,
      hasPassword: false,
    });
    // BR-31.1: /r/{token} only.
    const url = res.body.url as string;
    expect(url).toMatch(/\/r\/[A-Za-z0-9_-]{43}$/);
    for (const id of [workspace._id, projectId, a.assetId]) expect(url).not.toContain(id);
    // Default expiry: today + CFG-45 (14) days, end of day IST.
    expect(new Date(res.body.link.expiresAt as string).getTime()).toBe(
      startOfIstDay().getTime() + 15 * 86_400_000 - 1,
    );

    // §4.7: In review for the shared asset only (version and library badge).
    expect(await assetState(workspace._id, a.assetId)).toBe('in_review');
    expect(await assetState(workspace._id, b.assetId)).toBe('not_in_review');
    expect(
      (await AssetVersion.findOne({ workspaceId: workspace._id, _id: a.versionId }).lean())?.reviewState,
    ).toBe('in_review');
    const library = await api()
      .get(`${base}/projects/${projectId}/assets`)
      .query({ reviewState: 'in_review' })
      .set(owner.auth);
    expect((library.body.items as { id: string }[]).map((i) => i.id)).toEqual([a.assetId]);

    // G-08: the same Idempotency-Key gives the same link, not a second one. (The first
    // response is stored just after it is sent, so give it a moment.)
    await new Promise((r) => setTimeout(r, 100));
    const again = await api()
      .post(links)
      .set(owner.auth)
      .set('Idempotency-Key', 'create-1')
      .send({ name: 'Client round 1', targetType: 'assets', assetIds: [a.assetId] });
    expect(again.body.link.id).toBe(res.body.link.id);
    expect(await ReviewLink.countDocuments().setOptions({ skipTenantCheck: true })).toBe(1);
    expect(await AuditLog.countDocuments({ action: 'REVIEW_LINK_CREATED' })).toBe(1);

    // Copy again later (stored encrypted).
    const copy = await api().get(`${links}/${res.body.link.id}/url`).set(owner.auth);
    expect(copy.body).toMatchObject({ url, messageId: 'RL-06' });
    const stored = await ReviewLink.findById(res.body.link.id).setOptions({ skipTenantCheck: true }).lean();
    expect(JSON.stringify(stored)).not.toContain(tokenOf(url));
  });

  it('AC-31.2: assets still being checked are left out with RL-02; RL-01 and RL-03', async () => {
    const { owner, base, projectId, links } = await setup();
    const a = await ready(base, owner, projectId, 'hero.png');
    const scanning = await uploadAsset(app, base, owner, projectId, 'pending.png', await pngImage(100, 80));

    const res = await api()
      .post(links)
      .set(owner.auth)
      .send({ targetType: 'assets', assetIds: [a.assetId, scanning.assetId] });
    expect(res.status).toBe(201);
    expect(res.body.link.assetCount).toBe(1);
    expect(res.body.notices[1]).toMatchObject({
      messageId: 'RL-02',
      message:
        "1 selected assets are still being checked or failed the security check, so they weren't added: pending.",
    });

    const none = await api().post(links).set(owner.auth).send({ targetType: 'assets', assetIds: [] });
    expect(none.body.messageId).toBe('RL-01');

    await setCfg('CFG-50', 1);
    const b = await ready(base, owner, projectId, 'b.png');
    const tooMany = await api()
      .post(links)
      .set(owner.auth)
      .send({ targetType: 'assets', assetIds: [a.assetId, b.assetId] });
    expect(tooMany.body).toMatchObject({
      messageId: 'RL-03',
      message: 'A review link can include up to 1 assets. You selected 2.',
    });
  });

  it('checks expiry (FD-12/13/14), password (FD-16) and download limit (FD-29)', async () => {
    const { owner, base, projectId, links } = await setup();
    const a = await ready(base, owner, projectId, 'hero.png');
    const create = (extra: object) =>
      api()
        .post(links)
        .set(owner.auth)
        .send({ targetType: 'assets', assetIds: [a.assetId], ...extra });
    const field = (res: request.Response) => (res.body.fields as { messageId: string }[])[0]!.messageId;

    expect(field(await create({ expiresOn: '2026-02-30' }))).toBe('FD-12');
    expect(field(await create({ expiresOn: dayFromToday(0) }))).toBe('FD-13');
    expect(field(await create({ expiresOn: dayFromToday(91) }))).toBe('FD-14');
    expect(field(await create({ password: ' spaced ' }))).toBe('FD-16');
    expect(field(await create({ password: '12345' }))).toBe('FD-16');
    expect(field(await create({ allowDownload: true, downloadLimit: 1001 }))).toBe('FD-29');
    expect(
      (
        await create({
          expiresOn: dayFromToday(90),
          password: 'Brand@2026',
          allowDownload: true,
          downloadLimit: 3,
        })
      ).status,
    ).toBe(201);
  });

  it('AC-31.1: beyond the Free plan active link limit shows RL-04', async () => {
    const { owner, base, projectId, links } = await setup('free');
    const a = await ready(base, owner, projectId, 'hero.png');
    for (let i = 0; i < 5; i += 1) {
      expect(
        (
          await api()
            .post(links)
            .set(owner.auth)
            .send({ targetType: 'assets', assetIds: [a.assetId] })
        ).status,
      ).toBe(201);
    }
    const sixth = await api()
      .post(links)
      .set(owner.auth)
      .send({ targetType: 'assets', assetIds: [a.assetId] });
    expect(sixth.body).toMatchObject({
      messageId: 'RL-04',
      message: 'Your Free plan allows 5 active review links. Revoke an old link or upgrade to create more.',
    });
  });

  it('Whole project link (RL-13): every ready asset, including ones added later', async () => {
    const { workspace, owner, base, projectId, links } = await setup();
    const res = await api().post(links).set(owner.auth).send({ targetType: 'project' });
    expect(res.body.notices[1]).toMatchObject({
      messageId: 'RL-13',
      message:
        'Everyone with this link will see all current and future assets in Launch, once they pass the security check.',
    });
    const agent = await joinAs(tokenOf(res.body.url as string));
    const empty = await agent.get(`${guestPath(tokenOf(res.body.url as string))}/assets`);
    expect(empty.body).toMatchObject({ items: [], notice: { messageId: 'RV-14' } });

    const later = await ready(base, owner, projectId, 'later.png');
    expect(await assetState(workspace._id, later.assetId)).toBe('in_review');
    const list = await agent.get(`${guestPath(tokenOf(res.body.url as string))}/assets`);
    expect((list.body.items as { name: string }[]).map((i) => i.name)).toEqual(['later']);
  });
});

describe('P-32 edit or revoke', () => {
  async function withLink(extra: object = {}) {
    const ctx = await setup();
    const a = await ready(ctx.base, ctx.owner, ctx.projectId, 'hero.png');
    const created = await api()
      .post(ctx.links)
      .set(ctx.owner.auth)
      .send({ targetType: 'assets', assetIds: [a.assetId], ...extra });
    return {
      ...ctx,
      a,
      link: created.body.link as { id: string; rev: number },
      token: tokenOf(created.body.url as string),
    };
  }

  it('edits with rev (GEN-11), refuses a stale rev (GEN-05) and a limit below downloads (RL-10)', async () => {
    const { owner, links, link } = await withLink({ allowDownload: true });
    const res = await api()
      .patch(`${links}/${link.id}`)
      .set(owner.auth)
      .send({ rev: link.rev, name: 'Round 2', downloadLimit: 10 });
    expect(res.status).toBe(200);
    expect(res.body.notices[0].messageId).toBe('GEN-11');
    expect(res.body.link).toMatchObject({ name: 'Round 2', downloadLimit: 10 });

    const stale = await api()
      .patch(`${links}/${link.id}`)
      .set(owner.auth)
      .send({ rev: link.rev, name: 'Other' });
    expect(stale.body.messageId).toBe('GEN-05');

    await ReviewLink.updateOne({ _id: link.id }, { $set: { downloadCount: 4 } }).setOptions({
      skipTenantCheck: true,
    });
    const low = await api()
      .patch(`${links}/${link.id}`)
      .set(owner.auth)
      .send({ rev: res.body.link.rev, downloadLimit: 3 });
    expect(low.body).toMatchObject({
      messageId: 'RL-10',
      message: "The download limit can't be lower than the 4 downloads already made.",
    });
    expect(await AuditLog.countDocuments({ action: 'REVIEW_LINK_UPDATED' })).toBe(1);
  });

  it("AC-32.2: changing the password signs out the link's reviewers", async () => {
    const { owner, links, link, token } = await withLink();
    const agent = await joinAs(token);
    expect((await agent.get(`${guestPath(token)}/assets`)).status).toBe(200);

    await api().patch(`${links}/${link.id}`).set(owner.auth).send({ rev: link.rev, password: 'Brand@2026' });
    const after = await agent.get(`${guestPath(token)}/assets`);
    expect(after.status).toBe(401);
    expect(after.body.messageId).toBe('RV-01');
    expect(
      await ReviewerSession.countDocuments({ endedAt: null }).setOptions({ skipTenantCheck: true }),
    ).toBe(0);
  });

  it('revoke (RL-09): guests get RV-03 on their next action (AC-32.1); the asset leaves In review', async () => {
    const { workspace, owner, links, link, token, a } = await withLink();
    const agent = await joinAs(token);
    const res = await api().post(`${links}/${link.id}/revoke`).set(owner.auth);
    expect(res.body).toMatchObject({ messageId: 'RL-09', link: { state: 'revoked' } });

    const next = await agent.get(`${guestPath(token)}/assets`);
    expect(next.status).toBe(404);
    expect(next.body.messageId).toBe('RV-03');
    expect(await assetState(workspace._id, a.assetId)).toBe('not_in_review');

    // A Revoked link can't be edited or revoked again.
    expect(
      (await api().patch(`${links}/${link.id}`).set(owner.auth).send({ rev: 99, name: 'x' })).status,
    ).toBe(409);
    expect((await api().post(`${links}/${link.id}/revoke`).set(owner.auth)).status).toBe(409);
  });

  it('Members manage only their own links; another workspace gets 404 (AC-32.3)', async () => {
    const { workspace, links, link } = await withLink();
    const member = await makeUser();
    await addMember(workspace._id, member, 'member');
    expect((await api().post(`${links}/${link.id}/revoke`).set(member.auth)).status).toBe(403);

    const stranger = await makeWorkspace();
    const other = `/api/v1/w/${stranger.workspace.slug}${links.slice(links.indexOf('/projects'))}/${link.id}/revoke`;
    expect((await api().post(other).set(stranger.owner.auth)).status).toBe(404);
  });

  it('a future expiry makes an Expired link Active again (step 3)', async () => {
    const { workspace, owner, links, link, token, a } = await withLink();
    await ReviewLink.updateOne(
      { _id: link.id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    ).setOptions({ skipTenantCheck: true });
    expect((await runCleanup()).reviewLinksExpired).toBe(1);
    expect(await assetState(workspace._id, a.assetId)).toBe('not_in_review');
    const expired = await api().get(guestPath(token));
    expect(expired.status).toBe(410);
    expect(expired.body.messageId).toBe('RV-02');
    expect(expired.body.message).toMatch(/^This review link expired on .+\. Please ask .+ for a new link\.$/);

    const current = await api().get(`${links}/${link.id}`).set(owner.auth);
    expect(current.body.link.state).toBe('expired');
    const res = await api()
      .patch(`${links}/${link.id}`)
      .set(owner.auth)
      .send({ rev: current.body.link.rev, expiresOn: dayFromToday(7) });
    expect(res.body.link.state).toBe('active');
    expect(await assetState(workspace._id, a.assetId)).toBe('in_review');
    expect((await api().get(guestPath(token))).status).toBe(200);
  });

  it('archiving the project pauses its links (RV-03); unarchiving resumes them', async () => {
    const { workspace, owner, base, projectId, token, a } = await withLink();
    await api().post(`${base}/projects/${projectId}/archive`).set(owner.auth);
    expect((await api().get(guestPath(token))).body.messageId).toBe('RV-03');
    expect(await assetState(workspace._id, a.assetId)).toBe('not_in_review');

    await api().post(`${base}/projects/${projectId}/unarchive`).set(owner.auth);
    expect((await api().get(guestPath(token))).status).toBe(200);
    expect(await assetState(workspace._id, a.assetId)).toBe('in_review');
  });
});

describe('P-33 open a review link', () => {
  async function shared(extra: object = {}) {
    const ctx = await setup();
    const a = await ready(ctx.base, ctx.owner, ctx.projectId, 'hero.png');
    const b = await ready(ctx.base, ctx.owner, ctx.projectId, 'not-shared.png');
    const created = await api()
      .post(ctx.links)
      .set(ctx.owner.auth)
      .send({ name: 'Round 1', targetType: 'assets', assetIds: [a.assetId], ...extra });
    return {
      ...ctx,
      a,
      b,
      link: created.body.link as { id: string },
      token: tokenOf(created.body.url as string),
    };
  }

  it('identity first (RV-06), then the grid and viewer; cookies are HttpOnly, Lax and link-scoped', async () => {
    const { a, token, link } = await shared();
    const page = await api().get(guestPath(token));
    expect(page.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(page.body).toMatchObject({
      gate: 'identity',
      notice: { messageId: 'RV-06' },
      link: { name: 'Round 1', projectName: 'Launch' },
      branding: { brandColour: expect.any(String) },
    });

    const agent = request.agent(app);
    const join = await agent
      .post(`${guestPath(token)}/identity`)
      .send({ name: 'Priya Shah', email: 'Priya@Client.in' });
    expect(join.body).toMatchObject({
      gate: 'ready',
      reviewer: {
        name: 'Priya Shah',
        email: 'priya@client.in',
        switchLabel: 'Not Priya Shah? Switch reviewer',
      },
    });
    const cookie = join.headers['set-cookie']![0]!;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain(`Path=/api/v1/review/${token}`);
    expect(await AuditLog.countDocuments({ action: 'REVIEWER_JOINED' })).toBe(1);

    const grid = await agent.get(`${guestPath(token)}/assets`);
    expect(grid.body.items).toEqual([
      expect.objectContaining({
        id: a.assetId,
        name: 'hero',
        reviewState: 'in_review',
        currentVersion: expect.objectContaining({ label: 'V1' }),
      }),
    ]);
    // BR-33.4: nothing internal on guest pages.
    expect(JSON.stringify(grid.body)).not.toMatch(/tagIds|storageKey|createdBy|@example/);

    const viewer = await agent.get(`${guestPath(token)}/assets/${a.assetId}`);
    expect(viewer.status).toBe(200);
    expect(viewer.body).toMatchObject({
      canDownload: false,
      showDetails: true,
      version: { isCurrent: true, label: 'V1' },
    });
    expect((await fetch(viewer.body.version.urls.preview as string)).status).toBe(200);

    // Step 7: one view per reviewer per asset per day.
    await agent.get(`${guestPath(token)}/assets/${a.assetId}`);
    const stored = await ReviewLink.findById(link.id).setOptions({ skipTenantCheck: true }).lean();
    expect(stored).toMatchObject({ viewCount: 1 });
    expect(stored?.lastOpenedAt).toBeInstanceOf(Date);
  });

  it('BR-33.1: an asset outside the link gives RV-08; a changed token gives RV-03 (AC-31.3)', async () => {
    const { b, token } = await shared();
    const agent = await joinAs(token);
    const outside = await agent.get(`${guestPath(token)}/assets/${b.assetId}`);
    expect(outside.status).toBe(404);
    expect(outside.body.messageId).toBe('RV-08');

    const changed = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    for (const t of [changed, 'made-up', 'x'.repeat(43)]) {
      const res = await api().get(guestPath(t));
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        messageId: 'RV-03',
        message: "This review link isn't available. Please ask the person who sent it for a new link.",
      });
    }
  });

  it('password: RV-01, RV-04, and RV-05 after CFG-49 wrong tries (AC-33.1)', async () => {
    const { token } = await shared({ password: 'Brand@2026' });
    const agent = request.agent(app);
    expect((await agent.get(guestPath(token))).body).toMatchObject({
      gate: 'password',
      notice: { messageId: 'RV-01' },
    });
    expect(
      (await agent.post(`${guestPath(token)}/identity`).send({ name: 'Priya Shah', email: 'p@c.in' })).body
        .messageId,
    ).toBe('RV-01');

    const wrong = await agent.post(`${guestPath(token)}/password`).send({ password: 'nope' });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toMatchObject({ messageId: 'RV-04', message: 'That password is incorrect.' });

    const right = await agent.post(`${guestPath(token)}/password`).send({ password: 'Brand@2026' });
    expect(right.body.gate).toBe('identity');
    expect(
      (await agent.post(`${guestPath(token)}/identity`).send({ name: 'Priya Shah', email: 'p@c.in' })).status,
    ).toBe(201);

    const other = request.agent(app);
    for (let i = 0; i < 3; i += 1)
      await other.post(`${guestPath(token)}/password`).send({ password: 'nope' });
    const fifth = await other.post(`${guestPath(token)}/password`).send({ password: 'nope' });
    expect(fifth.status).toBe(429);
    expect(fifth.body.messageId).toBe('RV-05');
    expect(fifth.body.message).toMatch(/^Too many incorrect attempts\. Please wait .+ and try again\.$/);
    // Even the right password waits now.
    expect((await other.post(`${guestPath(token)}/password`).send({ password: 'Brand@2026' })).status).toBe(
      429,
    );
  });

  it("Switch reviewer (RV-07) clears this browser's identity", async () => {
    const { token } = await shared();
    const agent = await joinAs(token);
    const res = await agent.post(`${guestPath(token)}/switch`);
    expect(res.body.gate).toBe('identity');
    expect((await agent.get(`${guestPath(token)}/assets`)).body.messageId).toBe('RV-06');
  });

  it('downloads: only when allowed; each address counts; RV-12 at the limit', async () => {
    const { a, token } = await shared({ allowDownload: true, downloadLimit: 1 });
    const agent = await joinAs(token);
    const first = await agent.post(
      `${guestPath(token)}/assets/${a.assetId}/versions/${a.versionId}/download`,
    );
    expect(first.status).toBe(200);
    expect(first.body.fileName).toBe('hero.png');
    expect((await fetch(first.body.url as string)).status).toBe(200);

    const second = await agent.post(
      `${guestPath(token)}/assets/${a.assetId}/versions/${a.versionId}/download`,
    );
    expect(second.status).toBe(429);
    expect(second.body).toMatchObject({
      messageId: 'RV-12',
      message: 'The download limit for this link has been reached. You can still view and comment.',
    });
    const viewer = await agent.get(`${guestPath(token)}/assets/${a.assetId}`);
    expect(viewer.body).toMatchObject({
      canDownload: false,
      notices: [expect.objectContaining({ messageId: 'RV-12' })],
    });
    expect(await AuditLog.countDocuments({ action: 'LINK_DOWNLOADED' })).toBe(1);
  });

  it("downloads are refused when the link doesn't allow them", async () => {
    const { a, token } = await shared();
    const agent = await joinAs(token);
    expect(
      (await agent.post(`${guestPath(token)}/assets/${a.assetId}/versions/${a.versionId}/download`)).status,
    ).toBe(403);
  });

  it('a suspended workspace makes its links unavailable (RV-03)', async () => {
    const { workspace, token } = await shared();
    const { Workspace } = await import('../src/modules/workspaces/workspace.model.js');
    await Workspace.updateOne({ _id: workspace._id }, { $set: { state: 'suspended' } });
    expect((await api().get(guestPath(token))).body.messageId).toBe('RV-03');
  });
});
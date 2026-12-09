// File: tests/comments.test.ts

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { Asset } from '../src/modules/assets/asset.model.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { Comment } from '../src/modules/comments/comment.model.js';
import { ReviewerSession } from '../src/modules/review-links/reviewer-session.model.js';
import { closeQueues } from '../src/queues/queues.js';
import { runCleanup } from '../src/workers/cleanup.worker.js';

import { processVersion, uploadAsset, uploadVersion } from './helpers/assets.js';
import { lastCodeFor } from './helpers/auth.js';
import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { startFakeClamd, type FakeClamd } from './helpers/fake-clamd.js';
import { addMember, makeUser, makeWorkspace, type TestUser } from './helpers/factories.js';
import { ffmpegAvailable, pngImage, realMp4 } from './helpers/fixtures.js';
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

type View = {
  id: string;
  text: string;
  rev: number;
  status: string | null;
  pinNumber: number | null;
  replies: View[];
  [k: string]: unknown;
};

async function setup(fileName = 'hero.png', bytes?: Buffer) {
  const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
  const base = `/api/v1/w/${workspace.slug}`;
  const project = await api()
    .post(`${base}/projects`)
    .set(owner.auth)
    .send({ name: 'Diwali Launch', clientName: 'Acme Foods' });
  const projectId = project.body.project.id as string;
  const a = await uploadAsset(app, base, owner, projectId, fileName, bytes ?? (await pngImage(120, 90)));
  await processVersion(a);
  const link = await api()
    .post(`${base}/projects/${projectId}/review-links`)
    .set(owner.auth)
    .send({ targetType: 'assets', assetIds: [a.assetId] });
  const token = (link.body.url as string).split('/r/')[1]!;
  const comments = `${base}/assets/${a.assetId}/comments`;
  return { workspace, owner, base, projectId, a, token, comments, linkId: link.body.link.id as string };
}

/** A reviewer joined on the link in its own browser (cookie jar). */
async function reviewer(token: string, email = 'priya@client.in', name = 'Priya Shah') {
  const agent = request.agent(app);
  const joined = await agent.post(`/api/v1/review/${token}/identity`).send({ name, email });
  expect(joined.status).toBe(201);
  return agent;
}

const post = (path: string, user: TestUser, body: Record<string, unknown>) =>
  api().post(path).set(user.auth).send(body);

const fields = (res: request.Response) =>
  Object.fromEntries(
    (res.body.fields as { field: string; messageId: string }[]).map((f) => [f.field, f.messageId]),
  );

describe('P-34 add a comment or reply', () => {
  it('pins keep 4 decimals and get numbers; team-only comments never reach guests (AC-34.1, AC-34.2)', async () => {
    const { owner, a, token, comments } = await setup();
    const pin1 = await post(comments, owner, {
      versionId: a.versionId,
      text: 'Logo too small',
      pin: { x: 0.123456, y: 0.9 },
    });
    expect(pin1.status).toBe(201);
    expect(pin1.body.comment).toMatchObject({
      pin: { x: 0.1235, y: 0.9 },
      pinNumber: 1,
      status: 'open',
      statusLabel: 'Open',
      visibility: 'client',
      author: { type: 'user', verified: true },
      canEdit: true,
    });
    const general = await post(comments, owner, { versionId: a.versionId, text: 'Overall good' });
    expect(general.body.comment.pinNumber).toBeNull();
    const pin2 = await post(comments, owner, {
      versionId: a.versionId,
      text: 'Crop here',
      pin: { x: 0.5, y: 0.5 },
    });
    expect(pin2.body.comment.pinNumber).toBe(2);
    const team = await post(comments, owner, {
      versionId: a.versionId,
      text: 'Internal: client hates green',
      visibility: 'team',
    });
    // A reply under a team-only comment is team-only too.
    const teamReply = await post(comments, owner, {
      versionId: a.versionId,
      text: 'Agreed internally',
      parentId: team.body.comment.id,
    });
    expect(teamReply.body.comment).toMatchObject({ visibility: 'team', status: null });
    const reply = await post(comments, owner, {
      versionId: a.versionId,
      text: 'Will fix',
      parentId: pin1.body.comment.id,
    });
    expect(reply.status).toBe(201);

    const teamPanel = await api().get(comments).set(owner.auth);
    expect(teamPanel.body.counts).toEqual({ open: 4, inProgress: 0, resolved: 0 });
    expect((teamPanel.body.comments as View[]).map((c) => [c.text, c.replies.length])).toEqual([
      ['Logo too small', 1],
      ['Overall good', 0],
      ['Crop here', 0],
      ['Internal: client hates green', 1],
    ]);

    const agent = await reviewer(token);
    const guestPanel = await agent.get(`/api/v1/review/${token}/assets/${a.assetId}/comments`);
    expect(guestPanel.status).toBe(200);
    expect(guestPanel.body.counts).toEqual({ open: 3, inProgress: 0, resolved: 0 });
    const body = JSON.stringify(guestPanel.body);
    expect(body).not.toContain('Internal');
    expect(body).not.toContain('Agreed internally');
    expect(body).not.toContain('"visibility"');
    expect(body).not.toContain('@');
    expect(guestPanel.body.comments[0]).toMatchObject({ statusLabel: 'Open', canEdit: false });
    expect(await AuditLog.countDocuments({ action: 'COMMENT_ADDED' })).toBe(6);
  });

  it('checks text, pins, times and replies with the exact messages', async () => {
    const { owner, a, comments } = await setup();
    const empty = await post(comments, owner, { versionId: a.versionId, text: '   ' });
    expect(empty.status).toBe(400);
    expect(empty.body.fields[0]).toMatchObject({
      field: 'text',
      messageId: 'CM-01',
      message: 'Write a comment before posting.',
    });
    const long = await post(comments, owner, { versionId: a.versionId, text: 'x'.repeat(2001) });
    expect(long.body.fields[0].message).toBe('Comment can be at most 2000 characters. You have 2001.');
    expect(
      (await post(comments, owner, { versionId: a.versionId, text: 'ok', pin: { x: 1.5, y: 0 } })).status,
    ).toBe(400);
    // Times are for videos only.
    expect(fields(await post(comments, owner, { versionId: a.versionId, text: 'ok', timeSec: 2 }))).toEqual({
      timeSec: 'GEN-09',
    });

    const top = await post(comments, owner, { versionId: a.versionId, text: 'Top' });
    const reply = await post(comments, owner, {
      versionId: a.versionId,
      text: 'R',
      parentId: top.body.comment.id,
    });
    const nested = await post(comments, owner, {
      versionId: a.versionId,
      text: 'R2',
      parentId: reply.body.comment.id,
    });
    expect(nested.status).toBe(422);
    expect(nested.body).toMatchObject({
      messageId: 'CM-14',
      message: "You can't reply to a deleted comment.",
    });
    await api()
      .delete(`${comments.replace(/assets\/[^/]+\/comments$/, 'comments')}/${top.body.comment.id}`)
      .set(owner.auth)
      .send({ rev: 0 });
    const onDeleted = await post(comments, owner, {
      versionId: a.versionId,
      text: 'R3',
      parentId: top.body.comment.id,
    });
    expect(onDeleted.body.messageId).toBe('CM-14');
  });

  it('guests post as their reviewer session; a retry with the same key posts once; archived projects refuse', async () => {
    const { owner, base, projectId, a, token, comments } = await setup();
    const agent = await reviewer(token);
    const path = `/api/v1/review/${token}/assets/${a.assetId}/comments`;
    const key = 'b6f0c9a2-6a39-4f8e-9e65-1d1c1f0a7c11';
    const first = await agent
      .post(path)
      .set('Idempotency-Key', key)
      .send({ versionId: a.versionId, text: 'Make it pop', visibility: 'team', author: { name: 'CEO' } });
    expect(first.status).toBe(201);
    expect(first.body.comment.author).toEqual({ type: 'guest', name: 'Priya Shah', verified: false });
    await new Promise((r) => setTimeout(r, 100));
    const again = await agent
      .post(path)
      .set('Idempotency-Key', key)
      .send({ versionId: a.versionId, text: 'Make it pop', visibility: 'team', author: { name: 'CEO' } });
    expect(again.status).toBe(201);
    expect(await Comment.countDocuments({}).setOptions({ skipTenantCheck: true })).toBe(1);
    const stored = await Comment.findOne({}).setOptions({ skipTenantCheck: true }).lean();
    expect(stored).toMatchObject({
      visibility: 'client',
      author: { type: 'guest', email: 'priya@client.in' },
    });

    // The team sees the guest's email; the history names the reviewer.
    const panel = await api().get(comments).set(owner.auth);
    expect(panel.body.comments[0].author).toMatchObject({ name: 'Priya Shah', email: 'priya@client.in' });
    const history = await api()
      .get(`${base}/assets/${a.assetId}/history`)
      .query({ types: 'comment' })
      .set(owner.auth);
    expect(history.body.events[0]).toMatchObject({
      type: 'comment',
      actor: { type: 'guest', name: 'Priya Shah' },
      data: { text: 'Make it pop', isReply: false },
    });

    await api().post(`${base}/projects/${projectId}/archive`).set(owner.auth);
    const archived = await post(comments, owner, { versionId: a.versionId, text: 'late' });
    expect(archived.body.messageId).toBe('PR-02');
    expect((await agent.post(path).send({ versionId: a.versionId, text: 'late' })).body.messageId).toBe(
      'RV-03',
    );
  });

  it('AC-34.3: comments stay on V1 after V2; V2 shows them only under CM-13', async () => {
    const { owner, base, a, token, comments } = await setup();
    await post(comments, owner, { versionId: a.versionId, text: 'Fix the price' });
    const v2 = await uploadVersion(app, base, owner, a.assetId, 'hero2.png', await pngImage(130, 90));
    if ('refused' in v2) throw new Error('refused');
    await processVersion(v2.data);

    const current = await api().get(comments).set(owner.auth);
    expect(current.body.version).toMatchObject({ label: 'V2', isCurrent: true });
    expect(current.body.counts).toEqual({ open: 0, inProgress: 0, resolved: 0 });
    expect(current.body.earlier).toMatchObject({
      notice: { messageId: 'CM-13', message: '1 open comments from earlier versions' },
      comments: [{ text: 'Fix the price', versionNumber: 1 }],
    });
    const old = await api().get(comments).query({ versionId: a.versionId }).set(owner.auth);
    expect(old.body.counts.open).toBe(1);

    // A guest may still comment on V1 when older versions are shown; it stays on V1.
    const agent = await reviewer(token);
    const onOld = await agent
      .post(`/api/v1/review/${token}/assets/${a.assetId}/comments`)
      .send({ versionId: a.versionId, text: 'About V1' });
    expect(onOld.body.comment.versionNumber).toBe(1);
  });

  it.skipIf(!ffmpegAvailable)('videos: times within the duration (CM-06); a pin needs a time', async () => {
    const { owner, a, comments } = await setup('spot.mp4', realMp4(2));
    const late = await post(comments, owner, { versionId: a.versionId, text: 'Here', timeSec: 5 });
    expect(late.body.fields[0]).toMatchObject({
      messageId: 'CM-06',
      message: 'Choose a time within the video (0:00 to 0:02).',
    });
    const ok = await post(comments, owner, {
      versionId: a.versionId,
      text: 'Here',
      timeSec: 1.26,
      pin: { x: 0.2, y: 0.3 },
    });
    expect(ok.body.comment).toMatchObject({ timeSec: 1.3, timeLabel: '0:01.3', pinNumber: 1 });
    expect(
      fields(await post(comments, owner, { versionId: a.versionId, text: 'x', pin: { x: 0.2, y: 0.3 } })),
    ).toEqual({
      pin: 'GEN-09',
    });
  });

  it('purging the asset removes its comments', async () => {
    const { workspace, owner, base, a, comments } = await setup();
    await post(comments, owner, { versionId: a.versionId, text: 'Bye' });
    await api().delete(`${base}/assets/${a.assetId}`).set(owner.auth);
    await Asset.updateOne(
      { workspaceId: workspace._id, _id: a.assetId },
      { $set: { trashedAt: new Date(Date.now() - 31 * 86_400_000) } },
    );
    expect((await runCleanup()).assetsPurged).toBe(1);
    expect(await Comment.countDocuments({ workspaceId: workspace._id })).toBe(0);
  });
});

describe('P-39 comment status', () => {
  it('In progress → Resolved with a note; history shows who and when (AC-39.1); Resolved hidden by default', async () => {
    const { owner, base, a, token, comments } = await setup();
    const c = await post(comments, owner, { versionId: a.versionId, text: 'Bigger logo' });
    const status = `${base}/comments/${c.body.comment.id}/status`;

    const progress = await api().put(status).set(owner.auth).send({ status: 'in_progress', note: 'ignored' });
    expect(progress.body.notice).toMatchObject({
      messageId: 'CM-10',
      message: 'Comment marked In progress.',
    });
    const resolved = await api()
      .put(status)
      .set(owner.auth)
      .send({ status: 'resolved', note: 'Logo now 20% larger' });
    expect(resolved.body.comment).toMatchObject({
      status: 'resolved',
      resolutionNote: 'Logo now 20% larger',
      resolved: { by: expect.stringMatching(/^Test User /) },
    });
    expect(resolved.body.comment.statusHistory).toEqual([
      expect.objectContaining({ from: 'open', to: 'in_progress', note: '' }),
      expect.objectContaining({ from: 'in_progress', to: 'resolved', note: 'Logo now 20% larger' }),
    ]);

    // CM-11, no new history entry (BR-39.3).
    const again = await api().put(status).set(owner.auth).send({ status: 'resolved' });
    expect(again.status).toBe(409);
    expect(again.body.message).toMatch(/^This comment was already marked Resolved by Test User /);
    expect(
      (await Comment.findById(c.body.comment.id).setOptions({ skipTenantCheck: true }).lean())?.statusHistory,
    ).toHaveLength(2);
    expect(await AuditLog.countDocuments({ action: 'COMMENT_STATUS_CHANGED' })).toBe(2);

    const panel = await api().get(comments).set(owner.auth);
    expect(panel.body.comments).toEqual([]);
    expect(panel.body.resolvedToggle).toMatchObject({ messageId: 'CM-12', message: 'Show resolved (1)' });
    expect(
      (await api().get(comments).query({ showResolved: 'true' }).set(owner.auth)).body.comments,
    ).toHaveLength(1);

    // Guests see the label read-only, without the history or note.
    const agent = await reviewer(token);
    const guest = await agent
      .get(`/api/v1/review/${token}/assets/${a.assetId}/comments`)
      .query({ showResolved: 'true' });
    expect(guest.body.comments[0]).toMatchObject({ status: 'resolved', statusLabel: 'Resolved' });
    expect(guest.body.comments[0].statusHistory).toBeUndefined();
    expect(guest.body.comments[0].resolutionNote).toBeUndefined();

    // Re-open.
    const reopened = await api().put(status).set(owner.auth).send({ status: 'open' });
    expect(reopened.body.comment).toMatchObject({ status: 'open', resolved: null, resolutionNote: '' });
  });

  it('AC-39.2 "closed" is 400; AC-39.3 guests get GEN-03; replies have no status; two at once → one entry', async () => {
    const { workspace, owner, base, a, token, comments } = await setup();
    const c = await post(comments, owner, { versionId: a.versionId, text: 'Check spelling' });
    const id = c.body.comment.id as string;
    expect(
      (await api().put(`${base}/comments/${id}/status`).set(owner.auth).send({ status: 'closed' })).status,
    ).toBe(400);

    const agent = await reviewer(token);
    const guest = await agent
      .put(`/api/v1/review/${token}/comments/${id}/status`)
      .send({ status: 'resolved' });
    expect(guest.status).toBe(403);
    expect(guest.body.messageId).toBe('GEN-03');

    const reply = await post(comments, owner, { versionId: a.versionId, text: 'ok', parentId: id });
    const onReply = await api()
      .put(`${base}/comments/${reply.body.comment.id}/status`)
      .set(owner.auth)
      .send({ status: 'resolved' });
    expect(onReply.status).toBe(400);

    const member = await makeUser();
    await addMember(workspace._id, member, 'member');
    const both = await Promise.all([
      api().put(`${base}/comments/${id}/status`).set(owner.auth).send({ status: 'resolved' }),
      api().put(`${base}/comments/${id}/status`).set(member.auth).send({ status: 'resolved' }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)?.body.messageId).toBe('CM-11');
    expect(
      (await Comment.findById(id).setOptions({ skipTenantCheck: true }).lean())?.statusHistory,
    ).toHaveLength(1);
  });
});

describe('P-40 edit or delete my own comment', () => {
  it('edits and deletes within the window; others get GEN-03; after CFG-53 or once resolved: CM-08 (AC-40.1)', async () => {
    const { workspace, owner, base, a, comments } = await setup();
    const c = await post(comments, owner, { versionId: a.versionId, text: 'Typo heer' });
    const id = c.body.comment.id as string;
    const path = `${base}/comments/${id}`;

    const edited = await api().patch(path).set(owner.auth).send({ rev: 0, text: 'Typo here' });
    expect(edited.body).toMatchObject({
      notice: { messageId: 'GEN-11' },
      comment: { text: 'Typo here', edited: true },
    });
    expect((await AuditLog.findOne({ action: 'COMMENT_EDITED' }).lean())?.metadata).toMatchObject({
      oldText: 'Typo heer',
      newText: 'Typo here',
    });
    expect((await api().patch(path).set(owner.auth).send({ rev: 0, text: 'stale' })).body.messageId).toBe(
      'GEN-05',
    );

    const member = await makeUser();
    await addMember(workspace._id, member, 'member');
    expect((await api().patch(path).set(member.auth).send({ rev: 1, text: 'mine now' })).body.messageId).toBe(
      'GEN-03',
    );

    // Raw write: Mongoose keeps createdAt immutable.
    await Comment.collection.updateOne(
      { _id: id as never },
      { $set: { createdAt: new Date(Date.now() - 16 * 60_000) } },
    );
    const late = await api().patch(path).set(owner.auth).send({ rev: 1, text: 'later' });
    expect(late.status).toBe(409);
    expect(late.body.message).toBe(
      "Comments can be edited or deleted only within 15 minutes of posting, and only while they're Open.",
    );
    expect((await api().get(comments).set(owner.auth)).body.comments[0].canEdit).toBe(false);

    const second = await post(comments, owner, { versionId: a.versionId, text: 'Resolve me' });
    await api()
      .put(`${base}/comments/${second.body.comment.id}/status`)
      .set(owner.auth)
      .send({ status: 'resolved' });
    const resolved = await api()
      .delete(`${base}/comments/${second.body.comment.id}`)
      .set(owner.auth)
      .send({ rev: 1 });
    expect(resolved.body.messageId).toBe('CM-08');
  });

  it('delete keeps replies under CM-09; guests edit only their own (same reviewer session)', async () => {
    const { owner, a, token, comments } = await setup();
    const priya = await reviewer(token);
    const g = `/api/v1/review/${token}`;
    const mine = await priya
      .post(`${g}/assets/${a.assetId}/comments`)
      .send({ versionId: a.versionId, text: 'Change colour' });
    await post(comments, owner, {
      versionId: a.versionId,
      text: 'Which one?',
      parentId: mine.body.comment.id,
    });

    const other = await reviewer(token, 'ravi@client.in', 'Ravi Kumar');
    expect(
      (await other.patch(`${g}/comments/${mine.body.comment.id}`).send({ rev: 0, text: 'x' })).status,
    ).toBe(403);

    const edited = await priya
      .patch(`${g}/comments/${mine.body.comment.id}`)
      .send({ rev: 0, text: 'Change the colour' });
    expect(edited.body.comment.text).toBe('Change the colour');
    const deleted = await priya.delete(`${g}/comments/${mine.body.comment.id}`).send({ rev: 1 });
    expect(deleted.body).toMatchObject({ notice: { messageId: 'CM-09' } });

    const panel = await api().get(comments).set(owner.auth);
    expect(panel.body.comments[0]).toMatchObject({
      deleted: true,
      text: 'This comment was deleted.',
      replies: [{ text: 'Which one?' }],
    });
    expect(panel.body.counts.open).toBe(0);
    expect((await AuditLog.findOne({ action: 'COMMENT_DELETED' }).lean())?.metadata).toMatchObject({
      oldText: 'Change the colour',
    });
  });
});

describe('P-35 verify the reviewer email', () => {
  it('DC-01 prompt, DC-02 code, wrong code AU-02, right code verifies on this link only', async () => {
    const { owner, base, projectId, a, token, comments } = await setup();
    const agent = await reviewer(token);
    const g = `/api/v1/review/${token}`;
    const page = await agent.get(g);
    expect(page.body.reviewer).toMatchObject({
      verified: false,
      verification: {
        messageId: 'DC-01',
        message:
          "To approve or request changes, please confirm your email. We'll send a 6-digit code to priya@client.in.",
      },
    });

    const sent = await agent.post(`${g}/verification/code`);
    expect(sent.body).toMatchObject({
      verified: false,
      notice: {
        messageId: 'DC-02',
        message: `Code sent to priya@client.in. It expires in ${Math.round(cfg.get('CFG-02') / 60)} minutes.`,
      },
    });
    const code = lastCodeFor('priya@client.in');

    // BR-35.2: a code for this link doesn't verify the same email on another link.
    const link2 = await api()
      .post(`${base}/projects/${projectId}/review-links`)
      .set(owner.auth)
      .send({ targetType: 'assets', assetIds: [a.assetId] });
    const token2 = (link2.body.url as string).split('/r/')[1]!;
    const elsewhere = await reviewer(token2);
    const crossLink = await elsewhere.post(`/api/v1/review/${token2}/verification`).send({ code });
    expect(crossLink.body.messageId).toBe('AU-03');

    const wrong = await agent
      .post(`${g}/verification`)
      .send({ code: code === '000000' ? '111111' : '000000' });
    expect(wrong.status).toBe(422);
    expect(wrong.body.messageId).toBe('AU-02');
    expect((await agent.post(`${g}/verification`).send({ code: '12ab' })).status).toBe(400);

    const ok = await agent.post(`${g}/verification`).send({ code });
    expect(ok.body.verified).toBe(true);
    expect((await agent.get(g)).body.reviewer).toMatchObject({ verified: true, verification: null });
    expect(await AuditLog.countDocuments({ action: 'REVIEWER_VERIFIED' })).toBe(1);

    // Comments made now carry the verified tick.
    const c = await agent
      .post(`${g}/assets/${a.assetId}/comments`)
      .send({ versionId: a.versionId, text: 'Approved soon' });
    expect(c.body.comment.author.verified).toBe(true);
    expect((await api().get(comments).set(owner.auth)).body.comments[0].author.verified).toBe(true);

    // AC-35.2: after CFG-51 it asks again.
    await ReviewerSession.updateMany({}, { $set: { verifiedUntil: new Date(Date.now() - 1000) } }).setOptions(
      {
        skipTenantCheck: true,
      },
    );
    expect((await agent.get(g)).body.reviewer.verified).toBe(false);

    // BR-35.1: a new name or email starts unverified.
    await agent.post(`${g}/switch`);
    const rejoined = await agent.post(`${g}/identity`).send({ name: 'Priya S', email: 'priya@client.in' });
    expect(rejoined.body.reviewer.verified).toBe(false);
  });
});
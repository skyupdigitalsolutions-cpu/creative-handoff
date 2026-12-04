// File: tests/workspaces.test.ts

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { memoryTransport } from '../src/lib/email/index.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { Invitation } from '../src/modules/members/invitation.model.js';
import { Membership } from '../src/modules/members/membership.model.js';
import { OutboxEvent } from '../src/modules/outbox/outbox.model.js';
import { User } from '../src/modules/users/user.model.js';
import { Workspace } from '../src/modules/workspaces/workspace.model.js';

import { lastCodeFor } from './helpers/auth.js';
import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { addMember, makeUser, makeWorkspace, type TestUser } from './helpers/factories.js';

const app = createApp({ healthChecks: {} });
const api = () => request(app);

beforeAll(connectTestServices);
beforeEach(async () => {
  await resetTestData();
  cfg.reset();
  memoryTransport.clear();
});
afterAll(disconnectTestServices);

/** Accept token from the newest queued invitation email to `email`. */
async function inviteTokenFor(email: string): Promise<string> {
  const event = await OutboxEvent.findOne({ type: 'email.send', 'payload.to': email })
    .sort({ createdAt: -1 })
    .lean();
  const text = (event?.payload as { text?: string } | undefined)?.text ?? '';
  const match = /\/invite\/([^\s]+)/.exec(text)?.[1];
  if (!match) throw new Error(`No invitation email to ${email}`);
  return decodeURIComponent(match);
}

async function invite(slug: string, by: TestUser, email: string, role: 'member' | 'admin' = 'member') {
  return api().post(`/api/v1/w/${slug}/invitations`).set(by.auth).send({ email, role });
}

describe('P-07 create a workspace', () => {
  it('creates an Active Free workspace with the creator as Owner (WS-03, AC-07.3)', async () => {
    const user = await makeUser();
    const res = await api().post('/api/v1/workspaces').set(user.auth).send({ name: 'SkyUp Creative' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ messageId: 'WS-03', message: 'Workspace “SkyUp Creative” is ready.' });
    expect(res.body.workspace.slug).toMatch(/^skyup-creative-[a-z0-9]{4}$/);

    const ws = await Workspace.findById(res.body.workspace.id).lean();
    expect(ws).toMatchObject({
      planCode: 'free',
      state: 'active',
      ownerUserId: user.id,
      brandColour: '#1A73E8',
    });
    expect((ws?.settings as { utmLists: unknown }).utmLists).toEqual(cfg.get('CFG-44'));
    const owner = await Membership.findOne({ workspaceId: ws?._id, userId: user.id }).lean();
    expect(owner?.role).toBe('owner');
    expect((await User.findById(user.id).lean())?.lastWorkspaceId).toBe(ws?._id);
    expect(await AuditLog.countDocuments({ action: 'WORKSPACE_CREATED' })).toBe(1);

    const context = await api().get(`/api/v1/w/${ws?.slug}`).set(user.auth);
    expect(context.body.membership.role).toBe('owner');
  });

  it('AC-07.1: owning CFG-12 workspaces already shows WS-01', async () => {
    const user = await makeUser();
    for (const name of ['One Studio', 'Two Studio', 'Three Studio']) {
      expect((await api().post('/api/v1/workspaces').set(user.auth).send({ name })).status).toBe(201);
    }
    const res = await api().post('/api/v1/workspaces').set(user.auth).send({ name: 'Four Studio' });
    expect(res.status).toBe(409);
    expect(res.body.messageId).toBe('WS-01');
    expect(res.body.message).toContain('3 workspaces');
    expect(res.body.message).toContain('support@');
  });

  it('refuses a name the user already owns (FD-28), case-insensitively', async () => {
    const user = await makeUser();
    await api().post('/api/v1/workspaces').set(user.auth).send({ name: 'Brand Studio' });
    const res = await api().post('/api/v1/workspaces').set(user.auth).send({ name: 'brand studio' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ messageId: 'FD-28', field: 'name' });
  });

  it('AC-07.2: two users can use the same name; their slugs differ', async () => {
    const [a, b] = [await makeUser(), await makeUser()];
    const first = await api().post('/api/v1/workspaces').set(a.auth).send({ name: 'Same Name' });
    const second = await api().post('/api/v1/workspaces').set(b.auth).send({ name: 'Same Name' });
    expect(second.status).toBe(201);
    expect(second.body.workspace.slug).not.toBe(first.body.workspace.slug);
  });

  it('validates the name length (FD-06 with params) and colour (FD-22)', async () => {
    const user = await makeUser();
    const res = await api()
      .post('/api/v1/workspaces')
      .set(user.auth)
      .send({ name: 'AB', brandColour: 'blue' });
    expect(res.status).toBe(400);
    expect(res.body.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'name',
          messageId: 'FD-06',
          message: 'Workspace name must be 3–50 characters.',
        }),
        expect.objectContaining({ field: 'brandColour', messageId: 'FD-22' }),
      ]),
    );
  });

  it('needs a complete profile', async () => {
    const user = await makeUser({ profileComplete: false });
    const res = await api().post('/api/v1/workspaces').set(user.auth).send({ name: 'Early Bird' });
    expect(res.body.messageId).toBe('AU-09');
  });
});

describe('P-08 settings and branding', () => {
  it('saves name, colour and review defaults with the rev check and audits old/new', async () => {
    const { workspace, owner } = await makeWorkspace();
    const before = await api().get(`/api/v1/w/${workspace.slug}/settings`).set(owner.auth);
    expect(before.body.brandingNotice.messageId).toBe('WS-05');
    expect(before.body.reviewDefaults.defaultLinkExpiryDays).toBe(14);

    const res = await api()
      .patch(`/api/v1/w/${workspace.slug}/settings`)
      .set(owner.auth)
      .send({ rev: before.body.rev, brandColour: '#ff6600', reviewDefaults: { defaultLinkExpiryDays: 30 } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ messageId: 'GEN-11', brandColour: '#FF6600' });
    expect(res.body.reviewDefaults.defaultLinkExpiryDays).toBe(30);

    const audit = await AuditLog.findOne({ action: 'WORKSPACE_SETTINGS_CHANGED' }).lean();
    expect((audit?.metadata as { changes: unknown }).changes).toMatchObject({
      defaultLinkExpiryDays: { from: 14, to: 30 },
    });

    const stale = await api()
      .patch(`/api/v1/w/${workspace.slug}/settings`)
      .set(owner.auth)
      .send({ rev: before.body.rev, name: 'Renamed' });
    expect(stale.status).toBe(409);
    expect(stale.body.messageId).toBe('GEN-05');
  });

  it('refuses link expiry above CFG-46 with FD-29', async () => {
    const { workspace, owner } = await makeWorkspace();
    const res = await api()
      .patch(`/api/v1/w/${workspace.slug}/settings`)
      .set(owner.auth)
      .send({ rev: 0, reviewDefaults: { defaultLinkExpiryDays: 120 } });
    expect(res.status).toBe(400);
    expect(res.body.fields[0]).toMatchObject({
      field: 'reviewDefaults.defaultLinkExpiryDays',
      message: 'Enter a whole number from 1 to 90.',
    });
  });

  it('AC-08.1: a Member cannot open or save Settings (GEN-03)', async () => {
    const { workspace } = await makeWorkspace();
    const member = await makeUser();
    await addMember(workspace._id, member, 'member');
    expect((await api().get(`/api/v1/w/${workspace.slug}/settings`).set(member.auth)).status).toBe(403);
    const save = await api()
      .patch(`/api/v1/w/${workspace.slug}/settings`)
      .set(member.auth)
      .send({ rev: 0, name: 'Mine' });
    expect(save.body.messageId).toBe('GEN-03');
  });
});

describe('P-09 invite a member', () => {
  it('creates a Pending invitation and queues the email (MB-05, BR-09.2)', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
    const res = await api()
      .post(`/api/v1/w/${workspace.slug}/invitations`)
      .set(owner.auth)
      .send({ email: 'Neha@SkyUp.in', role: 'admin', message: 'Join us <b>today</b>' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ messageId: 'MB-05', message: 'Invitation sent to neha@skyup.in.' });

    const email = await OutboxEvent.findOne({ 'payload.to': 'neha@skyup.in' }).lean();
    const text = (email?.payload as { text: string }).text;
    expect(text).toContain(workspace.name);
    expect(text).toContain('as Admin');
    expect(text).toContain('IST');
    expect(text).toContain('Join us <b>today</b>'); // plain text, never rendered as HTML
    expect(await AuditLog.countDocuments({ action: 'INVITATION_SENT' })).toBe(1);
  });

  it('AC-09.2: an Admin can invite Members but not Admins', async () => {
    const { workspace } = await makeWorkspace({ planCode: 'pro' });
    const admin = await makeUser();
    await addMember(workspace._id, admin, 'admin');
    expect((await invite(workspace.slug, admin, 'a@x.in', 'member')).status).toBe(201);
    const res = await invite(workspace.slug, admin, 'b@x.in', 'admin');
    expect(res.status).toBe(403);
    expect(res.body.messageId).toBe('GEN-03');
  });

  it('AC-09.3: inviting an existing member shows MB-01 and creates nothing; a second invite shows MB-02', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
    const member = await makeUser({ email: 'in@team.in' });
    await addMember(workspace._id, member, 'member');
    const existing = await invite(workspace.slug, owner, 'in@team.in');
    expect(existing.body).toMatchObject({ messageId: 'MB-01', field: 'email' });
    expect(await Invitation.countDocuments({ workspaceId: workspace._id })).toBe(0);

    await invite(workspace.slug, owner, 'new@team.in');
    const again = await invite(workspace.slug, owner, 'new@team.in');
    expect(again.body.messageId).toBe('MB-02');
  });

  it('AC-09.1: at the plan member limit (pending invitations count) the next invite shows MB-03', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'free' }); // Free: 2 members
    expect((await invite(workspace.slug, owner, 'second@team.in')).status).toBe(201);
    const res = await invite(workspace.slug, owner, 'third@team.in');
    expect(res.status).toBe(422);
    expect(res.body.message).toBe(
      'Your Free plan allows 2 members, including pending invitations. Upgrade, or remove someone, to invite more.',
    );
  });

  it('is blocked while the workspace is over a plan limit (BL-09)', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro', overLimit: ['storage'] });
    const res = await invite(workspace.slug, owner, 'x@team.in');
    expect(res.body.messageId).toBe('BL-09');
  });
});

describe('P-10 accept an invitation', () => {
  it('previews, then accepts as the invited email (MB-10)', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
    await invite(workspace.slug, owner, 'priya@brand.in', 'admin');
    const token = await inviteTokenFor('priya@brand.in');

    const preview = await api().get('/api/v1/invitations/preview').query({ token });
    expect(preview.body).toMatchObject({
      workspaceName: workspace.name,
      role: 'admin',
      email: 'priya@brand.in',
    });

    const priya = await makeUser({ email: 'priya@brand.in' });
    const res = await api().post('/api/v1/invitations/accept').set(priya.auth).send({ token });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      messageId: 'MB-10',
      message: `Welcome to ${workspace.name}! You've joined as Admin.`,
      workspace: { slug: workspace.slug },
    });
    expect((await api().get(`/api/v1/w/${workspace.slug}`).set(priya.auth)).body.membership.role).toBe(
      'admin',
    );

    const twice = await api().post('/api/v1/invitations/accept').set(priya.auth).send({ token });
    expect(twice.body.messageId).toBe('MB-11');
    expect(await Membership.countDocuments({ workspaceId: workspace._id, userId: priya.id })).toBe(1);
  });

  it('AC-10.1: a different signed-in email gets MB-09', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
    await invite(workspace.slug, owner, 'invited@brand.in');
    const someoneElse = await makeUser({ email: 'other@brand.in' });
    const res = await api()
      .post('/api/v1/invitations/accept')
      .set(someoneElse.auth)
      .send({ token: await inviteTokenFor('invited@brand.in') });
    expect(res.status).toBe(403);
    expect(res.body.messageId).toBe('MB-09');
  });

  it('AC-10.2: an expired link shows MB-07', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
    await invite(workspace.slug, owner, 'late@brand.in');
    await Invitation.updateMany(
      { workspaceId: workspace._id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    const late = await makeUser({ email: 'late@brand.in' });
    const res = await api()
      .post('/api/v1/invitations/accept')
      .set(late.auth)
      .send({ token: await inviteTokenFor('late@brand.in') });
    expect(res.status).toBe(410);
    expect(res.body.messageId).toBe('MB-07');
  });

  it('AC-10.3 / AC-11.1: after Resend, the first link shows MB-08', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
    const sent = await invite(workspace.slug, owner, 'resend@brand.in');
    const firstToken = await inviteTokenFor('resend@brand.in');
    await api()
      .post(`/api/v1/w/${workspace.slug}/invitations/${sent.body.invitation.id}/resend`)
      .set(owner.auth);

    const user = await makeUser({ email: 'resend@brand.in' });
    const old = await api().post('/api/v1/invitations/accept').set(user.auth).send({ token: firstToken });
    expect(old.body.messageId).toBe('MB-08');
    const fresh = await api()
      .post('/api/v1/invitations/accept')
      .set(user.auth)
      .send({ token: await inviteTokenFor('resend@brand.in') });
    expect(fresh.body.messageId).toBe('MB-10');
  });

  it('lists my pending invitations after sign-in (AU-15) and accepts one', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
    await invite(workspace.slug, owner, 'list@brand.in');
    const user = await makeUser({ email: 'list@brand.in' });

    const mine = await api().get('/api/v1/me/invitations').set(user.auth);
    expect(mine.body.notice.message).toBe(
      'You have 1 pending invitation(s). Accept one to join that workspace.',
    );
    const id = mine.body.invitations[0].id as string;
    const res = await api().post(`/api/v1/me/invitations/${id}/accept`).set(user.auth);
    expect(res.body.messageId).toBe('MB-10');
  });

  it('MB-20 when the workspace filled up since the invitation was sent', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'free' });
    await invite(workspace.slug, owner, 'waiting@brand.in');
    await addMember(workspace._id, await makeUser(), 'member'); // now 2 members on Free
    const waiting = await makeUser({ email: 'waiting@brand.in' });
    const res = await api()
      .post('/api/v1/invitations/accept')
      .set(waiting.auth)
      .send({ token: await inviteTokenFor('waiting@brand.in') });
    expect(res.body.messageId).toBe('MB-20');
  });
});

describe('P-11 resend, copy link, revoke', () => {
  it('AC-11.2: the CFG-14+1th resend in 24 hours shows MB-12; Copy link counts too', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
    const sent = await invite(workspace.slug, owner, 'r@brand.in');
    const base = `/api/v1/w/${workspace.slug}/invitations/${sent.body.invitation.id}`;

    expect((await api().post(`${base}/resend`).set(owner.auth)).body.messageId).toBe('MB-05');
    const copied = await api().post(`${base}/copy-link`).set(owner.auth);
    expect(copied.body).toMatchObject({ messageId: 'MB-21', message: 'Invitation link copied.' });
    expect(copied.body.link).toMatch(/\/invite\//);
    expect((await api().post(`${base}/resend`).set(owner.auth)).status).toBe(200);
    const fourth = await api().post(`${base}/resend`).set(owner.auth);
    expect(fourth.status).toBe(429);
    expect(fourth.body.message).toBe(
      'This invitation was resent 3 times in the last 24 hours. Please try again later.',
    );
  });

  it('revokes (MB-13) and refuses to revoke twice (409)', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
    const sent = await invite(workspace.slug, owner, 'gone@brand.in');
    const url = `/api/v1/w/${workspace.slug}/invitations/${sent.body.invitation.id}/revoke`;
    expect((await api().post(url).set(owner.auth)).body.message).toBe('Invitation to gone@brand.in revoked.');
    expect((await api().post(url).set(owner.auth)).status).toBe(409);
    expect(await AuditLog.countDocuments({ action: 'INVITATION_REVOKED' })).toBe(1);
  });

  it('an Admin cannot manage an Admin-role invitation', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
    const admin = await makeUser();
    await addMember(workspace._id, admin, 'admin');
    const sent = await invite(workspace.slug, owner, 'boss@brand.in', 'admin');
    const res = await api()
      .post(`/api/v1/w/${workspace.slug}/invitations/${sent.body.invitation.id}/revoke`)
      .set(admin.auth);
    expect(res.status).toBe(403);
  });
});

describe('P-12 change role or remove a member', () => {
  it("changes a role (MB-16) and protects the Owner's role (MB-17)", async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
    const member = await makeUser({ name: 'Ravi Kumar' });
    const m = await addMember(workspace._id, member, 'member');
    const res = await api()
      .patch(`/api/v1/w/${workspace.slug}/members/${m._id}/role`)
      .set(owner.auth)
      .send({ role: 'admin' });
    expect(res.body.message).toBe('Ravi Kumar is now Admin.');
    expect(await AuditLog.countDocuments({ action: 'ROLE_CHANGED' })).toBe(1);

    const ownerMembership = await Membership.findOne({ workspaceId: workspace._id, role: 'owner' }).lean();
    const locked = await api()
      .patch(`/api/v1/w/${workspace.slug}/members/${ownerMembership?._id}/role`)
      .set(owner.auth)
      .send({ role: 'member' });
    expect(locked.body.messageId).toBe('MB-17');
  });

  it('Admins remove Members but not Admins; AC-12.1: the removed person then gets GEN-07', async () => {
    const { workspace } = await makeWorkspace({ planCode: 'pro' });
    const admin = await makeUser();
    const otherAdmin = await makeUser();
    const member = await makeUser({ name: 'Leaving Person' });
    await addMember(workspace._id, admin, 'admin');
    const oa = await addMember(workspace._id, otherAdmin, 'admin');
    const m = await addMember(workspace._id, member, 'member');

    const denied = await api().delete(`/api/v1/w/${workspace.slug}/members/${oa._id}`).set(admin.auth);
    expect(denied.status).toBe(403);

    const removed = await api().delete(`/api/v1/w/${workspace.slug}/members/${m._id}`).set(admin.auth);
    expect(removed.body.message).toBe('Leaving Person has been removed.');
    const after = await api().get(`/api/v1/w/${workspace.slug}`).set(member.auth);
    expect(after.status).toBe(404);
    expect(after.body.messageId).toBe('GEN-07');
  });

  it('lists active members', async () => {
    const { workspace, owner } = await makeWorkspace();
    const res = await api().get(`/api/v1/w/${workspace.slug}/members`).set(owner.auth);
    expect(res.body.members).toEqual([expect.objectContaining({ userId: owner.id, role: 'owner' })]);
  });
});

describe('P-13 leave a workspace', () => {
  it('a Member leaves and loses access; AC-13.1 it disappears from their list', async () => {
    const { workspace } = await makeWorkspace();
    const member = await makeUser();
    await addMember(workspace._id, member, 'member');
    expect((await api().post(`/api/v1/w/${workspace.slug}/leave`).set(member.auth)).status).toBe(204);
    expect((await api().get(`/api/v1/w/${workspace.slug}`).set(member.auth)).status).toBe(404);
    expect((await api().get('/api/v1/me/workspaces').set(member.auth)).body.workspaces).toHaveLength(0);
    expect(await AuditLog.countDocuments({ action: 'MEMBER_LEFT' })).toBe(1);
  });

  it("the Owner can't leave (MB-19)", async () => {
    const { workspace, owner } = await makeWorkspace();
    const res = await api().post(`/api/v1/w/${workspace.slug}/leave`).set(owner.auth);
    expect(res.status).toBe(409);
    expect(res.body.messageId).toBe('MB-19');
  });
});

describe('P-14 transfer ownership', () => {
  async function setup() {
    const { workspace, owner } = await makeWorkspace({ planCode: 'pro', name: 'Transfer Studio' });
    const admin = await makeUser({ name: 'Pooja Rao' });
    const adminMembership = await addMember(workspace._id, admin, 'admin');
    return { workspace, owner, admin, adminMembership };
  }

  it('moves ownership with the emailed code (WS-10); exactly one Owner; AC-14.1 old Owner loses billing', async () => {
    const { workspace, owner, admin, adminMembership } = await setup();
    const base = `/api/v1/w/${workspace.slug}/ownership`;
    const body = { newOwnerMembershipId: adminMembership._id, confirmName: 'Transfer Studio' };

    expect((await api().post(`${base}/code`).set(owner.auth).send(body)).status).toBe(202);
    const res = await api()
      .post(`${base}/transfer`)
      .set(owner.auth)
      .send({ ...body, code: lastCodeFor(owner.email) });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe("Pooja Rao is now the Owner of Transfer Studio. You're now an Admin.");

    expect((await Workspace.findById(workspace._id).lean())?.ownerUserId).toBe(admin.id);
    expect(
      await Membership.countDocuments({ workspaceId: workspace._id, role: 'owner', state: 'active' }),
    ).toBe(1);
    const oldOwner = await api().get(`/api/v1/w/${workspace.slug}`).set(owner.auth);
    expect(oldOwner.body.membership.role).toBe('admin');
    expect(oldOwner.body.permissions['workspace:manage-billing']).toBeUndefined();
    expect(await OutboxEvent.countDocuments({ 'payload.tag': 'ownership-transferred' })).toBe(2);
    expect(await AuditLog.countDocuments({ action: 'OWNERSHIP_TRANSFERRED' })).toBe(1);
  });

  it('WS-09 for a Member, WS-06 for a wrong name, WS-13 when the new Owner is at the limit', async () => {
    const { workspace, owner, admin, adminMembership } = await setup();
    const member = await makeUser();
    const memberMembership = await addMember(workspace._id, member, 'member');
    const url = `/api/v1/w/${workspace.slug}/ownership/code`;

    const notAdmin = await api()
      .post(url)
      .set(owner.auth)
      .send({ newOwnerMembershipId: memberMembership._id, confirmName: 'Transfer Studio' });
    expect(notAdmin.body.messageId).toBe('WS-09');

    const wrongName = await api()
      .post(url)
      .set(owner.auth)
      .send({ newOwnerMembershipId: adminMembership._id, confirmName: 'transfer studio' });
    expect(wrongName.body.messageId).toBe('WS-06');

    for (let i = 0; i < 3; i += 1) await makeWorkspace({ owner: admin });
    const atLimit = await api()
      .post(url)
      .set(owner.auth)
      .send({ newOwnerMembershipId: adminMembership._id, confirmName: 'Transfer Studio' });
    expect(atLimit.body.message).toBe(
      "Pooja Rao already owns the maximum number of workspaces, so they can't take ownership.",
    );
  });

  it('only the Owner can transfer (GEN-03 for an Admin)', async () => {
    const { workspace, admin, adminMembership } = await setup();
    const res = await api()
      .post(`/api/v1/w/${workspace.slug}/ownership/code`)
      .set(admin.auth)
      .send({ newOwnerMembershipId: adminMembership._id, confirmName: 'Transfer Studio' });
    expect(res.status).toBe(403);
  });
});

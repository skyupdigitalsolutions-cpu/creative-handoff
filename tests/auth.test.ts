// File: tests/auth.test.ts

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { PlatformSetting } from '../src/config/platform-setting.model.js';
import { memoryTransport } from '../src/lib/email/index.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { OtpChallenge } from '../src/modules/auth/otp-challenge.model.js';
import { Session } from '../src/modules/auth/session.model.js';
import { createSession } from '../src/modules/auth/session.service.js';
import { Membership } from '../src/modules/members/membership.model.js';
import { User } from '../src/modules/users/user.model.js';

import { lastCodeFor, refreshCookieFrom, signInViaApi } from './helpers/auth.js';
import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { addMember, makeUser, makeWorkspace } from './helpers/factories.js';

const app = createApp({ healthChecks: {} });
const api = () => request(app);

/** Applies platform CFG overrides for one test (cleared by resetTestData + cfg.reset). */
async function overrideCfg(values: Record<string, unknown>) {
  await PlatformSetting.create(Object.entries(values).map(([_id, value]) => ({ _id, value })));
  await cfg.refresh();
}

beforeAll(connectTestServices);
beforeEach(async () => {
  await resetTestData();
  cfg.reset();
  memoryTransport.clear();
});
afterAll(disconnectTestServices);

describe('P-01 sign in with an email code', () => {
  it('AC-01.1: a new email gets a code, then name + terms, then is signed in', async () => {
    const requested = await api().post('/api/v1/auth/code').send({ email: '  Asha@Brand.IN ' });
    expect(requested.status).toBe(202);
    expect(requested.body.messageId).toBe('AU-01');
    expect(requested.body.message).toBe(
      "We've sent a 6-digit code to asha@brand.in. It expires in 10 minutes. If you can't find it, check your spam folder.",
    );

    const email = memoryTransport.sent.at(-1);
    expect(email?.text).toContain('IST');
    expect(email?.text).toContain("If you didn't ask for this, ignore this email.");
    expect(email?.text).not.toMatch(/https?:\/\//);

    const verified = await api()
      .post('/api/v1/auth/verify')
      .send({ email: 'asha@brand.in', code: lastCodeFor('asha@brand.in') });
    expect(verified.status).toBe(200);
    expect(verified.body.isNewUser).toBe(true);
    expect(verified.body.user.profileComplete).toBe(false);
    const setCookie = (verified.headers['set-cookie'] as unknown as string[]).join(';');
    expect(setCookie).toMatch(/chh_rt=.+HttpOnly/i);
    expect(setCookie).toMatch(/Path=\/api\/v1\/auth/);
    const auth = { Authorization: `Bearer ${verified.body.accessToken as string}` };

    // App is locked until name + terms are saved.
    const locked = await api().get('/api/v1/me/workspaces').set(auth);
    expect(locked.status).toBe(403);
    expect(locked.body.messageId).toBe('AU-09');

    const noTerms = await api().post('/api/v1/me/complete-profile').set(auth).send({ name: 'Asha' });
    expect(noTerms.status).toBe(400);
    expect(noTerms.body.fields).toEqual([
      expect.objectContaining({ field: 'acceptTerms', messageId: 'AU-09' }),
    ]);

    const done = await api()
      .post('/api/v1/me/complete-profile')
      .set(auth)
      .send({ name: 'Asha K. D’Souza'.replace('’', "'"), acceptTerms: true });
    expect(done.status).toBe(200);
    expect(done.body.profileComplete).toBe(true);

    const workspaces = await api().get('/api/v1/me/workspaces').set(auth);
    expect(workspaces.status).toBe(200);
    expect(workspaces.body.notice.messageId).toBe('AU-19');

    expect(await AuditLog.countDocuments({ action: { $in: ['USER_CREATED', 'LOGIN_SUCCESS'] } })).toBe(2);
  });

  it('AC-01.2: an existing user signs in without the name/terms step', async () => {
    const existing = await makeUser({ email: 'ravi@kiran.in' });
    const { res } = await signInViaApi(app, 'ravi@kiran.in');
    expect(res.status).toBe(200);
    expect(res.body.isNewUser).toBe(false);
    expect(res.body.user).toMatchObject({ id: existing.id, profileComplete: true });
  });

  it('AC-01.3: wrong codes count down, then even the right code is refused until a new code after CFG-07', async () => {
    await api().post('/api/v1/auth/code').send({ email: 'neha@skyup.in' });
    const right = lastCodeFor('neha@skyup.in');
    const wrong = right === '000000' ? '111111' : '000000';

    for (const left of [4, 3, 2, 1, 0]) {
      const res = await api().post('/api/v1/auth/verify').send({ email: 'neha@skyup.in', code: wrong });
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({ messageId: 'AU-02', params: { left } });
    }
    const sixth = await api().post('/api/v1/auth/verify').send({ email: 'neha@skyup.in', code: right });
    expect(sixth.status).toBe(429);
    expect(sixth.body.messageId).toBe('AU-04');
    expect(sixth.body.message).toBe(
      'Too many incorrect codes. Please wait 15 minutes and request a new code.',
    );

    const newCode = await api().post('/api/v1/auth/code').send({ email: 'neha@skyup.in' });
    expect(newCode.status).toBe(429);
    expect(newCode.body.messageId).toBe('AU-04');
    expect(await AuditLog.countDocuments({ action: 'LOGIN_LOCKED' })).toBe(1);
  });

  it('AC-01.4: an expired code is refused with AU-03', async () => {
    await api().post('/api/v1/auth/code').send({ email: 'old@code.in' });
    await OtpChallenge.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await api()
      .post('/api/v1/auth/verify')
      .send({ email: 'old@code.in', code: lastCodeFor('old@code.in') });
    expect(res.status).toBe(422);
    expect(res.body.messageId).toBe('AU-03');
  });

  it('AC-01.5: requesting a second code makes the first one stop working', async () => {
    await overrideCfg({ 'CFG-04': 0 });
    await api().post('/api/v1/auth/code').send({ email: 'two@codes.in' });
    const first = lastCodeFor('two@codes.in');
    await api().post('/api/v1/auth/code').send({ email: 'two@codes.in' });
    const second = lastCodeFor('two@codes.in');

    if (first !== second) {
      const old = await api().post('/api/v1/auth/verify').send({ email: 'two@codes.in', code: first });
      expect(old.status).toBe(422);
    }
    const res = await api().post('/api/v1/auth/verify').send({ email: 'two@codes.in', code: second });
    expect(res.status).toBe(200);
  });

  it('a used code cannot be used again (BR-01.4)', async () => {
    await api().post('/api/v1/auth/code').send({ email: 'once@code.in' });
    const code = lastCodeFor('once@code.in');
    expect((await api().post('/api/v1/auth/verify').send({ email: 'once@code.in', code })).status).toBe(200);
    const again = await api().post('/api/v1/auth/verify').send({ email: 'once@code.in', code });
    expect(again.body.messageId).toBe('AU-03');
  });

  it('AC-01.6: the code request answers the same for known and unknown emails', async () => {
    await makeUser({ email: 'known@brand.in' });
    const known = await api().post('/api/v1/auth/code').send({ email: 'known@brand.in' });
    const unknown = await api().post('/api/v1/auth/code').send({ email: 'unknown@brand.in' });
    expect(known.status).toBe(unknown.status);
    expect(Object.keys(known.body as object).sort()).toEqual(Object.keys(unknown.body as object).sort());
    expect(await User.countDocuments({ email: 'unknown@brand.in' })).toBe(0);
  });

  it('AC-01.7: a disabled user gets AU-08 after a correct code, and no session cookie', async () => {
    await makeUser({ email: 'off@brand.in', state: 'disabled' });
    const { res } = await signInViaApi(app, 'off@brand.in');
    expect(res.status).toBe(403);
    expect(res.body.messageId).toBe('AU-08');
    expect(refreshCookieFrom(res)).toBeNull();
  });

  it('enforces the resend wait (CFG-04) with AU-05', async () => {
    await api().post('/api/v1/auth/code').send({ email: 'quick@brand.in' });
    const res = await api().post('/api/v1/auth/code').send({ email: 'quick@brand.in' });
    expect(res.status).toBe(429);
    expect(res.body.messageId).toBe('AU-05');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('limits code requests per email (CFG-05) with AU-06', async () => {
    await overrideCfg({ 'CFG-04': 0, 'CFG-05': 2 });
    expect((await api().post('/api/v1/auth/code').send({ email: 'many@brand.in' })).status).toBe(202);
    expect((await api().post('/api/v1/auth/code').send({ email: 'many@brand.in' })).status).toBe(202);
    const third = await api().post('/api/v1/auth/code').send({ email: 'many@brand.in' });
    expect(third.status).toBe(429);
    expect(third.body.messageId).toBe('AU-06');
  });

  it('rejects a malformed email and code with FD messages', async () => {
    const email = await api().post('/api/v1/auth/code').send({ email: 'asha@brand' });
    expect(email.body.fields).toEqual([expect.objectContaining({ field: 'email', messageId: 'FD-02' })]);
    const code = await api().post('/api/v1/auth/verify').send({ email: 'asha@brand.in', code: '12ab' });
    expect(code.body.fields).toEqual([expect.objectContaining({ field: 'code', messageId: 'FD-15' })]);
  });
});

describe('P-03 sessions and sign-out', () => {
  it('refresh rotates the refresh token and returns a new access token', async () => {
    const user = await makeUser();
    const res = await api().post('/api/v1/auth/refresh').set('Cookie', `chh_rt=${user.refreshCookie}`);
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toEqual(expect.any(String));
    const next = refreshCookieFrom(res);
    expect(next).not.toBeNull();
    expect(next).not.toBe(user.refreshCookie);
  });

  it('AC-03.2: two tabs refreshing with the same token at once are not treated as theft', async () => {
    const user = await makeUser();
    const first = await api().post('/api/v1/auth/refresh').set('Cookie', `chh_rt=${user.refreshCookie}`);
    const second = await api().post('/api/v1/auth/refresh').set('Cookie', `chh_rt=${user.refreshCookie}`);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(refreshCookieFrom(second)).toBeNull();
    expect((await Session.findById(user.sessionId).lean())?.revokedAt).toBeNull();
  });

  it('AC-03.1: reusing an old refresh token signs the session out', async () => {
    const user = await makeUser();
    await api().post('/api/v1/auth/refresh').set('Cookie', `chh_rt=${user.refreshCookie}`);
    await Session.updateOne({ _id: user.sessionId }, { $set: { rotatedAt: new Date(Date.now() - 60_000) } });

    const reused = await api().post('/api/v1/auth/refresh').set('Cookie', `chh_rt=${user.refreshCookie}`);
    expect(reused.status).toBe(401);
    expect((await Session.findById(user.sessionId).lean())?.revokedReason).toBe('reuse_detected');
    expect(await AuditLog.countDocuments({ action: 'SESSION_REUSE_DETECTED' })).toBe(1);
    expect((await api().get('/api/v1/me').set(user.auth)).status).toBe(401);
  });

  it('sign out ends the session immediately (AU-13), even for a still-valid access token', async () => {
    const user = await makeUser();
    const res = await api().post('/api/v1/auth/sign-out').set('Cookie', `chh_rt=${user.refreshCookie}`);
    expect(res.body.messageId).toBe('AU-13');
    expect((await api().get('/api/v1/me').set(user.auth)).status).toBe(401);
    expect(
      (await api().post('/api/v1/auth/refresh').set('Cookie', `chh_rt=${user.refreshCookie}`)).status,
    ).toBe(401);
  });

  it('sign out all other sessions shows AU-14 on the other device', async () => {
    const user = await makeUser({ email: 'two@devices.in' });
    const { auth: laptop } = await signInViaApi(app, 'two@devices.in');

    const list = await api().get('/api/v1/me/sessions').set(laptop);
    expect(list.body.sessions).toHaveLength(2);

    const res = await api().post('/api/v1/me/sessions/sign-out-others').set(laptop);
    expect(res.body.signedOut).toBe(1);
    const phone = await api().get('/api/v1/me').set(user.auth);
    expect(phone.status).toBe(401);
    expect(phone.body.messageId).toBe('AU-14');
    expect((await api().get('/api/v1/me').set(laptop)).status).toBe(200);
  });

  it('ends the oldest session beyond CFG-11', async () => {
    await overrideCfg({ 'CFG-11': 2 });
    const first = await makeUser();
    await Session.updateOne(
      { _id: first.sessionId },
      { $set: { lastUsedAt: new Date(Date.now() - 60_000) } },
    );
    const second = await createSession(first.id, { ip: '127.0.0.1', userAgent: 'tab 2' });
    const third = await createSession(first.id, { ip: '127.0.0.1', userAgent: 'tab 3' });

    expect(await Session.countDocuments({ userId: first.id, revokedAt: null })).toBe(2);
    expect((await Session.findById(first.sessionId).lean())?.revokedReason).toBe('session_limit');
    expect((await Session.findById(second.sessionId).lean())?.revokedAt).toBeNull();
    expect((await Session.findById(third.sessionId).lean())?.revokedAt).toBeNull();
    expect((await api().get('/api/v1/me').set(first.auth)).status).toBe(401);
  });

  it('refuses refresh from another site (BR-03.3)', async () => {
    const user = await makeUser();
    const res = await api()
      .post('/api/v1/auth/refresh')
      .set('Origin', 'https://evil.example')
      .set('Cookie', `chh_rt=${user.refreshCookie}`);
    expect(res.status).toBe(403);
  });

  it('marks API responses as not cacheable (AC-03.3)', async () => {
    const user = await makeUser();
    const res = await api().get('/api/v1/me').set(user.auth);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('a disabled user is stopped on the next request (BR-03.2)', async () => {
    const user = await makeUser();
    await User.updateOne({ _id: user.id }, { $set: { state: 'disabled' } });
    const res = await api().get('/api/v1/me').set(user.auth);
    expect(res.status).toBe(403);
    expect(res.body.messageId).toBe('AU-08');
  });
});

describe('P-04 choose or switch workspace', () => {
  it('opens the only workspace', async () => {
    const { workspace, owner } = await makeWorkspace();
    const res = await api().get('/api/v1/me/workspaces').set(owner.auth);
    expect(res.body).toMatchObject({ open: workspace.slug, notice: null });
    expect(res.body.workspaces).toHaveLength(1);
  });

  it('shows the picker for several workspaces, then remembers the choice', async () => {
    const user = await makeUser();
    const { workspace: a } = await makeWorkspace({ owner: user, name: 'Alpha' });
    await makeWorkspace({ owner: user, name: 'Beta' });

    const before = await api().get('/api/v1/me/workspaces').set(user.auth);
    expect(before.body.open).toBeNull();

    expect((await api().put('/api/v1/me/last-workspace').set(user.auth).send({ slug: a.slug })).status).toBe(
      204,
    );
    const after = await api().get('/api/v1/me/workspaces').set(user.auth);
    expect(after.body.open).toBe(a.slug);
  });

  it('AU-20 when the remembered workspace is no longer accessible', async () => {
    const user = await makeUser();
    const { workspace: lost } = await makeWorkspace({ name: 'Lost Agency' });
    const membership = await addMember(lost._id, user, 'member');
    await makeWorkspace({ owner: user, name: 'Home Studio' });
    await api().put('/api/v1/me/last-workspace').set(user.auth).send({ slug: lost.slug });
    await Membership.updateOne({ _id: membership._id, workspaceId: lost._id }, { $set: { state: 'ended' } });

    const res = await api().get('/api/v1/me/workspaces').set(user.auth);
    expect(res.body.notice).toMatchObject({
      messageId: 'AU-20',
      message: "You no longer have access to Lost Agency. We've opened Home Studio instead.",
    });
  });

  it("won't remember a workspace the user isn't a member of", async () => {
    const user = await makeUser();
    const { workspace } = await makeWorkspace();
    const res = await api().put('/api/v1/me/last-workspace').set(user.auth).send({ slug: workspace.slug });
    expect(res.status).toBe(404);
  });
});

describe('P-05 edit my profile', () => {
  it('saves name and mobile with GEN-11 and normalises the mobile', async () => {
    const user = await makeUser();
    const res = await api()
      .patch('/api/v1/me')
      .set(user.auth)
      .send({ name: 'Priya Sharma', mobile: '098450 12345', rev: 0 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      name: 'Priya Sharma',
      mobile: '+919845012345',
      rev: 1,
      messageId: 'GEN-11',
    });
  });

  it('rejects an invalid mobile with FD-03 and a stale rev with GEN-05', async () => {
    const user = await makeUser();
    const bad = await api().patch('/api/v1/me').set(user.auth).send({ mobile: '12345', rev: 0 });
    expect(bad.body.fields).toEqual([expect.objectContaining({ field: 'mobile', messageId: 'FD-03' })]);

    await api().patch('/api/v1/me').set(user.auth).send({ name: 'First Edit', rev: 0 });
    const stale = await api().patch('/api/v1/me').set(user.auth).send({ name: 'Second Edit', rev: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body.messageId).toBe('GEN-05');
  });

  it('AC-05.1: only edits the caller, whatever IDs the request contains', async () => {
    const me = await makeUser();
    const other = await makeUser({ name: 'Other Person' });
    await api()
      .patch('/api/v1/me')
      .set(me.auth)
      .send({ id: other.id, userId: other.id, name: 'Hacked', rev: 0 });
    expect((await User.findById(other.id).lean())?.name).toBe('Other Person');
  });
});

describe('P-06 delete my account', () => {
  it('AC-06.1: an Owner cannot delete their account (AU-16)', async () => {
    const { owner } = await makeWorkspace();
    const res = await api().post('/api/v1/me/deletion/code').set(owner.auth).send({ confirm: 'DELETE' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ messageId: 'AU-16', params: { count: 1 } });
  });

  it('requires DELETE in capitals (AU-17)', async () => {
    const user = await makeUser();
    const res = await api().post('/api/v1/me/deletion/code').set(user.auth).send({ confirm: 'delete' });
    expect(res.status).toBe(400);
    expect(res.body.fields).toEqual([expect.objectContaining({ field: 'confirm', messageId: 'AU-17' })]);
  });

  it('deletes the account and AC-06.2: the email can sign up again as a new user', async () => {
    const user = await makeUser({ email: 'leaving@brand.in' });
    const { workspace } = await makeWorkspace();
    await addMember(workspace._id, user, 'member');

    expect(
      (await api().post('/api/v1/me/deletion/code').set(user.auth).send({ confirm: 'DELETE' })).status,
    ).toBe(202);
    const confirm = await api()
      .post('/api/v1/me/deletion/confirm')
      .set(user.auth)
      .send({ confirm: 'DELETE', code: lastCodeFor('leaving@brand.in') });
    expect(confirm.status).toBe(200);
    expect(confirm.body.messageId).toBe('AU-18');

    const deleted = await User.findById(user.id).lean();
    expect(deleted).toMatchObject({ name: 'Deleted user', state: 'deleted', mobile: null });
    expect(deleted?.email).not.toContain('leaving');
    expect(await Session.countDocuments({ userId: user.id, revokedAt: null })).toBe(0);
    const membership = await Membership.findOne({ workspaceId: workspace._id, userId: user.id }).lean();
    expect(membership?.state).toBe('ended');
    const audit = await AuditLog.findOne({ action: 'USER_DELETED' }).lean();
    expect(audit?.entityId).toBe(user.id);
    expect(JSON.stringify(audit)).not.toContain('leaving@brand.in');
    expect((await api().get('/api/v1/me').set(user.auth)).status).toBe(401);

    const again = await signInViaApi(app, 'leaving@brand.in');
    expect(again.res.body.isNewUser).toBe(true);
    expect(again.res.body.user.id).not.toBe(user.id);
  });
});

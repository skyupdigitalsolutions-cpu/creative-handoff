// File: tests/day2.test.ts

import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { PlatformSetting } from '../src/config/platform-setting.model.js';
import { withTransaction } from '../src/database/transaction.js';
import { memoryTransport } from '../src/lib/email/index.js';
import { authenticate } from '../src/middleware/authenticate.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { idempotency } from '../src/middleware/idempotency.js';
import { permit } from '../src/middleware/permit.js';
import { rateLimit } from '../src/middleware/rate-limit.js';
import { requestId } from '../src/middleware/request-id.js';
import { requireWithinPlan } from '../src/middleware/require-within-plan.js';
import { resolveTenant } from '../src/middleware/resolve-tenant.js';
import { enforceWorkspaceState } from '../src/middleware/workspace-state.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { recordAudit, systemActor } from '../src/modules/audit/audit.service.js';
import { Membership } from '../src/modules/members/membership.model.js';
import { OutboxEvent } from '../src/modules/outbox/outbox.model.js';
import { enqueueOutbox } from '../src/modules/outbox/outbox.service.js';
import { closeQueues } from '../src/queues/queues.js';
import { createNotificationsWorker } from '../src/workers/notifications.worker.js';
import { relayOutboxOnce } from '../src/workers/outbox-relay.js';

import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { addMember, makeUser, makeWorkspace } from './helpers/factories.js';

const healthChecks = {};
const app = createApp({ healthChecks });

beforeAll(connectTestServices);
beforeEach(async () => {
  await resetTestData();
  cfg.reset();
  memoryTransport.clear();
});
afterAll(async () => {
  await closeQueues();
  await disconnectTestServices();
});

/** App with the real tenant chain and a few test routes behind it. */
function tenantHarness(register: (router: express.Router) => void) {
  const harness = express();
  harness.use(requestId, express.json());
  const router = express.Router({ mergeParams: true });
  register(router);
  harness.use('/w/:slug', authenticate, idempotency, resolveTenant, enforceWorkspaceState(), router);
  harness.use(errorHandler);
  return harness;
}

describe('CFG service', () => {
  it('returns code defaults', () => {
    expect(cfg.get('CFG-02')).toBe(600);
    expect(cfg.get('CFG-60').pro.maxMembers).toBe(10);
  });

  it('applies a valid platform override after refresh', async () => {
    await PlatformSetting.create({ _id: 'CFG-02', value: 900 });
    await cfg.refresh();
    expect(cfg.get('CFG-02')).toBe(900);
  });

  it('ignores overrides with the wrong shape or for non-platform settings', async () => {
    await PlatformSetting.create([
      { _id: 'CFG-03', value: 'five' },
      { _id: 'CFG-08', value: 60 }, // release-scope: code only
      { _id: 'CFG-99', value: 1 }, // unknown key
    ]);
    await cfg.refresh();
    expect(cfg.get('CFG-03')).toBe(5);
    expect(cfg.get('CFG-08')).toBe(900);
  });

  it('uses a workspace value for workspace-scope settings only', () => {
    expect(cfg.getForWorkspace('CFG-45', { 'CFG-45': 30 })).toBe(30);
    expect(cfg.getForWorkspace('CFG-46', { 'CFG-46': 365 })).toBe(90);
  });
});

describe('authenticate (P-03)', () => {
  it('rejects a request without a token', async () => {
    const { workspace } = await makeWorkspace();
    const res = await request(app).get(`/api/v1/w/${workspace.slug}`);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'TOKEN_MISSING', messageId: 'GEN-08' });
  });

  it('rejects a forged token', async () => {
    const { workspace } = await makeWorkspace();
    const forged = jwt.sign({ sid: 'ses_x' }, 'not-the-real-secret-0123456789abcdef', { subject: 'usr_x' });
    const res = await request(app)
      .get(`/api/v1/w/${workspace.slug}`)
      .set('Authorization', `Bearer ${forged}`);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('TOKEN_INVALID');
  });

  it('rejects an expired token', async () => {
    const { workspace } = await makeWorkspace();
    const expired = jwt.sign({ sid: 'ses_x' }, process.env.JWT_SECRET ?? '', {
      subject: 'usr_x',
      issuer: 'chh-api',
      audience: 'chh-web',
      expiresIn: -10,
    });
    const res = await request(app)
      .get(`/api/v1/w/${workspace.slug}`)
      .set('Authorization', `Bearer ${expired}`);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('TOKEN_EXPIRED');
  });
});

describe('workspace access (G-13, G-16)', () => {
  it('gives a member their workspace, role and permissions', async () => {
    const { workspace, owner } = await makeWorkspace();
    const res = await request(app).get(`/api/v1/w/${workspace.slug}`).set(owner.auth);
    expect(res.status).toBe(200);
    expect(res.body.workspace).toMatchObject({ id: workspace._id, slug: workspace.slug, state: 'active' });
    expect(res.body.membership.role).toBe('owner');
    expect(res.body.permissions['workspace:delete']).toBe('all');
  });

  it('shows a Member only Member permissions', async () => {
    const { workspace } = await makeWorkspace();
    const member = await makeUser();
    await addMember(workspace._id, member, 'member');
    const res = await request(app).get(`/api/v1/w/${workspace.slug}`).set(member.auth);
    expect(res.body.permissions['projects:update']).toBe('own');
    expect(res.body.permissions['workspace:delete']).toBeUndefined();
  });

  it('returns the same 404 for a non-member, an unknown slug and an ended membership', async () => {
    const { workspace } = await makeWorkspace();
    const stranger = await makeUser();
    const former = await makeUser();
    await Membership.create({
      workspaceId: workspace._id,
      userId: former.id,
      role: 'member',
      state: 'ended',
    });

    for (const [slug, user] of [
      [workspace.slug, stranger],
      ['no-such-workspace', stranger],
      [workspace.slug, former],
    ] as const) {
      const res = await request(app).get(`/api/v1/w/${slug}`).set(user.auth);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: 'WORKSPACE_NOT_FOUND', messageId: 'GEN-07' });
    }
  });
});

describe('workspace state (G-17)', () => {
  it('blocks a suspended workspace with GEN-12', async () => {
    const { workspace, owner } = await makeWorkspace({ state: 'suspended' });
    const res = await request(app).get(`/api/v1/w/${workspace.slug}`).set(owner.auth);
    expect(res.status).toBe(403);
    expect(res.body.messageId).toBe('GEN-12');
    expect(res.body.message).toContain('support@');
  });

  it('signs members out of a workspace pending deletion with GEN-07', async () => {
    const { workspace, owner } = await makeWorkspace({ state: 'pending_deletion' });
    const res = await request(app).get(`/api/v1/w/${workspace.slug}`).set(owner.auth);
    expect(res.status).toBe(404);
    expect(res.body.messageId).toBe('GEN-07');
  });

  it('blocks usage-adding actions when over limit with BL-09, but not other actions', async () => {
    const { workspace, owner } = await makeWorkspace({ planCode: 'free', overLimit: ['storage'] });
    const harness = tenantHarness((r) => {
      r.post('/upload', permit('assets:upload'), requireWithinPlan(), (_req, res) => {
        res.json({ ok: true });
      });
      r.post('/rename', permit('assets:edit'), (_req, res) => {
        res.json({ ok: true });
      });
    });
    const blocked = await request(harness).post(`/w/${workspace.slug}/upload`).set(owner.auth);
    expect(blocked.status).toBe(422);
    expect(blocked.body.message).toBe(
      'Your workspace is over its storage limit on the Free plan. Upgrade, or free up storage space, to continue.',
    );
    const allowed = await request(harness).post(`/w/${workspace.slug}/rename`).set(owner.auth);
    expect(allowed.status).toBe(200);
  });
});

describe('permit (BPD §3.2)', () => {
  const harness = tenantHarness((r) => {
    r.post('/archive', permit('projects:archive'), (req, res) => {
      res.json({ scope: req.permissionScope });
    });
    r.patch('/project', permit('projects:update'), (req, res) => {
      res.json({ scope: req.permissionScope });
    });
  });

  it('lets Owner and Admin archive, and refuses a Member with GEN-03', async () => {
    const { workspace, owner } = await makeWorkspace();
    const admin = await makeUser();
    const member = await makeUser();
    await addMember(workspace._id, admin, 'admin');
    await addMember(workspace._id, member, 'member');

    expect((await request(harness).post(`/w/${workspace.slug}/archive`).set(owner.auth)).status).toBe(200);
    expect((await request(harness).post(`/w/${workspace.slug}/archive`).set(admin.auth)).status).toBe(200);
    const denied = await request(harness).post(`/w/${workspace.slug}/archive`).set(member.auth);
    expect(denied.status).toBe(403);
    expect(denied.body.messageId).toBe('GEN-03');
  });

  it("gives a Member 'own' scope where the matrix says own only", async () => {
    const { workspace } = await makeWorkspace();
    const member = await makeUser();
    await addMember(workspace._id, member, 'member');
    const res = await request(harness).patch(`/w/${workspace.slug}/project`).set(member.auth);
    expect(res.body.scope).toBe('own');
  });
});

describe('idempotency (G-08)', () => {
  let counter = 0;
  const harness = tenantHarness((r) => {
    r.post('/counter', (req, res) => {
      counter += 1;
      res.status(201).json({ counter, echo: (req.body as { note?: string }).note ?? null });
    });
  });

  beforeEach(() => {
    counter = 0;
  });

  it('replays the first response for a repeated key without running the action again', async () => {
    const { workspace, owner } = await makeWorkspace();
    const send = () =>
      request(harness)
        .post(`/w/${workspace.slug}/counter`)
        .set(owner.auth)
        .set('Idempotency-Key', 'form-abc-12345')
        .send({ note: 'hello' });

    const first = await send();
    const second = await send();
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(counter).toBe(1);
  });

  it('rejects the same key with a different body', async () => {
    const { workspace, owner } = await makeWorkspace();
    const url = `/w/${workspace.slug}/counter`;
    await request(harness)
      .post(url)
      .set(owner.auth)
      .set('Idempotency-Key', 'form-xyz-12345')
      .send({ note: 'a' });
    const res = await request(harness)
      .post(url)
      .set(owner.auth)
      .set('Idempotency-Key', 'form-xyz-12345')
      .send({ note: 'b' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('keeps keys separate per user', async () => {
    const { workspace, owner } = await makeWorkspace();
    const admin = await makeUser();
    await addMember(workspace._id, admin, 'admin');
    const url = `/w/${workspace.slug}/counter`;
    await request(harness).post(url).set(owner.auth).set('Idempotency-Key', 'shared-key-123').send({});
    await request(harness).post(url).set(admin.auth).set('Idempotency-Key', 'shared-key-123').send({});
    expect(counter).toBe(2);
  });

  it('runs every request when no key is sent', async () => {
    const { workspace, owner } = await makeWorkspace();
    await request(harness).post(`/w/${workspace.slug}/counter`).set(owner.auth).send({});
    await request(harness).post(`/w/${workspace.slug}/counter`).set(owner.auth).send({});
    expect(counter).toBe(2);
  });
});

describe('rate limits (G-18)', () => {
  it('returns 429 GEN-04 with Retry-After once the limit is used up', async () => {
    const limited = express();
    limited.use(requestId);
    limited.get(
      '/x',
      rateLimit({ name: 'test', points: 2, durationSec: 60, key: () => 'same' }),
      (_req, res) => {
        res.json({ ok: true });
      },
    );
    limited.use(errorHandler);

    expect((await request(limited).get('/x')).status).toBe(200);
    expect((await request(limited).get('/x')).status).toBe(200);
    const blocked = await request(limited).get('/x');
    expect(blocked.status).toBe(429);
    expect(blocked.body.messageId).toBe('GEN-04');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(blocked.body.message).toMatch(/Please wait \d+ (seconds|minute|minutes) and try again\./);
  });
});

describe('audit + outbox in one transaction (G-24)', () => {
  const email = { to: 'asha@brand.in', subject: 'Hello', text: 'Hi Asha', tag: 'test' };

  it('commits the audit record and outbox event together', async () => {
    await withTransaction(async (session) => {
      await recordAudit(
        systemActor('req_test'),
        { action: 'WORKSPACE_CREATED', workspaceId: 'ws_1', entityType: 'workspace', entityId: 'ws_1' },
        session,
      );
      await enqueueOutbox('email.send', email, { session, workspaceId: 'ws_1' });
    });
    expect(await AuditLog.countDocuments({})).toBe(1);
    expect(await OutboxEvent.countDocuments({ state: 'pending' })).toBe(1);
  });

  it('saves neither when the transaction fails', async () => {
    await expect(
      withTransaction(async (session) => {
        await recordAudit(
          systemActor(),
          { action: 'WORKSPACE_CREATED', workspaceId: 'ws_1', entityType: 'workspace', entityId: 'ws_1' },
          session,
        );
        await enqueueOutbox('email.send', email, { session });
        throw new Error('business rule failed');
      }),
    ).rejects.toThrow('business rule failed');
    expect(await AuditLog.countDocuments({})).toBe(0);
    expect(await OutboxEvent.countDocuments({})).toBe(0);
  });

  it('delivers an outbox email through the queue and the notifications worker', async () => {
    const worker = createNotificationsWorker();
    try {
      await enqueueOutbox('email.send', email);
      expect(await relayOutboxOnce()).toBe(1);
      expect(await OutboxEvent.countDocuments({ state: 'dispatched' })).toBe(1);

      const deadline = Date.now() + 10_000;
      while (memoryTransport.sent.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(memoryTransport.sent).toHaveLength(1);
      expect(memoryTransport.sent[0]).toMatchObject({ to: 'asha@brand.in', subject: 'Hello' });
    } finally {
      await worker.close();
    }
  });
});

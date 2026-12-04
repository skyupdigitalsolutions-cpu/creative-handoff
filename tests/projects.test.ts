// File: tests/projects.test.ts

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { Folder } from '../src/modules/folders/folder.model.js';
import { Project } from '../src/modules/projects/project.model.js';
import { closeQueues, getQueue } from '../src/queues/queues.js';
import { runCleanup, scheduleCleanup } from '../src/workers/cleanup.worker.js';

import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { addMember, makeUser, makeWorkspace, type TestUser } from './helpers/factories.js';

const app = createApp({ healthChecks: {} });
const api = () => request(app);

beforeAll(connectTestServices);
beforeEach(async () => {
  await resetTestData();
  cfg.reset();
});
afterAll(async () => {
  await closeQueues();
  await disconnectTestServices();
});

async function setup() {
  const { workspace, owner } = await makeWorkspace({ planCode: 'pro' });
  const member = await makeUser();
  await addMember(workspace._id, member, 'member');
  const base = `/api/v1/w/${workspace.slug}`;
  return { workspace, owner, member, base };
}

async function createProject(
  base: string,
  user: TestUser,
  name = 'Diwali 2026 – Reels',
  clientName = 'Tanishq Retail',
) {
  const res = await api().post(`${base}/projects`).set(user.auth).send({ name, clientName });
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  return res.body.project as { id: string; name: string; rev: number };
}

describe('P-16 create a project', () => {
  it('creates an Active project (PR-01) and audits it; AC-16.2 a Member can create', async () => {
    const { member, base } = await setup();
    const res = await api()
      .post(`${base}/projects`)
      .set(member.auth)
      .send({ name: 'Monsoon Sale', clientName: 'Bata India', description: 'Feed and stories' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ messageId: 'PR-01', message: 'Project “Monsoon Sale” created.' });
    expect(res.body.project).toMatchObject({ state: 'active', workStatus: 'in_progress', readOnly: false });
    expect(await AuditLog.countDocuments({ action: 'PROJECT_CREATED' })).toBe(1);
  });

  it('AC-16.1: a duplicate name in any case shows FD-28; parallel creates leave exactly one', async () => {
    const { owner, base } = await setup();
    await createProject(base, owner, 'Brand Film');
    const dup = await api()
      .post(`${base}/projects`)
      .set(owner.auth)
      .send({ name: 'BRAND film', clientName: 'Zerodha' });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ messageId: 'FD-28', field: 'name' });

    const results = await Promise.all(
      [1, 2, 3].map(() =>
        api().post(`${base}/projects`).set(owner.auth).send({ name: 'Race', clientName: 'Client' }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.messageId === 'FD-28')).toBe(true);
  });

  it('validates fields with their exact messages', async () => {
    const { owner, base } = await setup();
    const res = await api().post(`${base}/projects`).set(owner.auth).send({ name: 'X', workStatus: 'done' });
    expect(res.body.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'name', message: 'Project name must be 2–80 characters.' }),
        expect.objectContaining({ field: 'clientName', message: 'Client name is required.' }),
        expect.objectContaining({ field: 'workStatus', message: 'Choose a work status from the list.' }),
      ]),
    );
  });
});

describe('P-17 edit a project', () => {
  it('saves changes with the rev check (GEN-11) and audits changed fields', async () => {
    const { owner, base } = await setup();
    const project = await createProject(base, owner);
    const res = await api()
      .patch(`${base}/projects/${project.id}`)
      .set(owner.auth)
      .send({ rev: project.rev, workStatus: 'on_hold', clientName: 'Tanishq' });
    expect(res.body).toMatchObject({ messageId: 'GEN-11', workStatus: 'on_hold', rev: 1 });
    const audit = await AuditLog.findOne({ action: 'PROJECT_UPDATED' }).lean();
    expect((audit?.metadata as { changes: object }).changes).toMatchObject({
      workStatus: { from: 'in_progress', to: 'on_hold' },
    });

    const stale = await api()
      .patch(`${base}/projects/${project.id}`)
      .set(owner.auth)
      .send({ rev: 0, name: 'Late Edit' });
    expect(stale.body.messageId).toBe('GEN-05');
  });

  it("AC-17.1: a Member can edit their own project but not someone else's (GEN-03)", async () => {
    const { owner, member, base } = await setup();
    const ownersProject = await createProject(base, owner, 'Owners Project');
    const membersProject = await createProject(base, member, 'Members Project');
    const denied = await api()
      .patch(`${base}/projects/${ownersProject.id}`)
      .set(member.auth)
      .send({ rev: 0, name: 'Mine Now' });
    expect(denied.status).toBe(403);
    expect(denied.body.messageId).toBe('GEN-03');
    const allowed = await api()
      .patch(`${base}/projects/${membersProject.id}`)
      .set(member.auth)
      .send({ rev: 0, name: 'Renamed By Me' });
    expect(allowed.status).toBe(200);
  });
});

describe('listing and search (G-23)', () => {
  it('filters by state, searches name and client, and pages with Load more', async () => {
    const { owner, base } = await setup();
    for (const [name, client] of [
      ['Alpha Launch', 'Acme'],
      ['Beta Launch', 'Bata India'],
      ['Gamma Teaser', 'Acme'],
    ]) {
      await createProject(base, owner, name, client);
    }
    const page1 = await api().get(`${base}/projects`).query({ limit: 2 }).set(owner.auth);
    expect(page1.body.items).toHaveLength(2);
    const page2 = await api()
      .get(`${base}/projects`)
      .query({ limit: 2, cursor: page1.body.nextCursor })
      .set(owner.auth);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.nextCursor).toBeNull();

    const byClient = await api().get(`${base}/projects`).query({ q: 'acme' }).set(owner.auth);
    expect((byClient.body.items as { name: string }[]).map((p) => p.name).sort()).toEqual([
      'Alpha Launch',
      'Gamma Teaser',
    ]);

    const tooShort = await api().get(`${base}/projects`).query({ q: 'a' }).set(owner.auth);
    expect(tooShort.body.fields[0]).toMatchObject({
      field: 'q',
      message: 'Type at least 2 characters to search.',
    });

    const special = await api().get(`${base}/projects`).query({ q: '%"(' }).set(owner.auth);
    expect(special.status).toBe(200);
  });
});

describe('P-18 folders', () => {
  it('nests up to CFG-21 levels; AC-18.1 the 4th level is refused with PR-10', async () => {
    const { member, base } = await setup();
    const project = await createProject(base, member);
    const url = `${base}/projects/${project.id}/folders`;
    const l1 = await api().post(url).set(member.auth).send({ name: 'Reels' });
    const l2 = await api().post(url).set(member.auth).send({ name: '9x16', parentFolderId: l1.body.id });
    const l3 = await api().post(url).set(member.auth).send({ name: 'Cutdowns', parentFolderId: l2.body.id });
    expect(l3.body.depth).toBe(3);
    const l4 = await api().post(url).set(member.auth).send({ name: 'Too Deep', parentFolderId: l3.body.id });
    expect(l4.status).toBe(422);
    expect(l4.body.message).toBe('Folders can be at most 3 levels deep.');

    const list = await api().get(url).set(member.auth);
    expect((list.body.folders as { name: string }[]).map((f) => f.name)).toEqual([
      'Reels',
      '9x16',
      'Cutdowns',
    ]);
  });

  it('names are unique within the same parent only (FD-28)', async () => {
    const { owner, base } = await setup();
    const project = await createProject(base, owner);
    const url = `${base}/projects/${project.id}/folders`;
    const a = await api().post(url).set(owner.auth).send({ name: 'Statics' });
    expect((await api().post(url).set(owner.auth).send({ name: 'statics' })).body.messageId).toBe('FD-28');
    expect(
      (await api().post(url).set(owner.auth).send({ name: 'Statics', parentFolderId: a.body.id })).status,
    ).toBe(201);
  });

  it('renames with rev; AC-18.2 a non-empty folder cannot be deleted (PR-11)', async () => {
    const { owner, base } = await setup();
    const project = await createProject(base, owner);
    const url = `${base}/projects/${project.id}/folders`;
    const parent = await api().post(url).set(owner.auth).send({ name: 'Statics' });
    const child = await api()
      .post(url)
      .set(owner.auth)
      .send({ name: 'Feed', parentFolderId: parent.body.id });

    const renamed = await api()
      .patch(`${url}/${parent.body.id}`)
      .set(owner.auth)
      .send({ rev: 0, name: 'Static Ads' });
    expect(renamed.body.name).toBe('Static Ads');

    const blocked = await api().delete(`${url}/${parent.body.id}`).set(owner.auth);
    expect(blocked.status).toBe(409);
    expect(blocked.body.message).toBe("This folder isn't empty. Move or delete its 1 items first.");
    expect((await api().delete(`${url}/${child.body.id}`).set(owner.auth)).status).toBe(204);
    expect((await api().delete(`${url}/${parent.body.id}`).set(owner.auth)).status).toBe(204);
  });
});

describe('P-18 tags', () => {
  it('normalises names (FF-15), refuses bad or duplicate tags, renames and deletes', async () => {
    const { owner, base } = await setup();
    const created = await api().post(`${base}/tags`).set(owner.auth).send({ name: '  Diwali Sale ' });
    expect(created.status).toBe(201);
    expect(created.body.name).toBe('diwali-sale');

    expect(
      (await api().post(`${base}/tags`).set(owner.auth).send({ name: 'diwali sale' })).body.messageId,
    ).toBe('FD-28');
    const bad = await api().post(`${base}/tags`).set(owner.auth).send({ name: 'sale!' });
    expect(bad.body.fields[0].messageId).toBe('FD-24');

    const renamed = await api()
      .patch(`${base}/tags/${created.body.id}`)
      .set(owner.auth)
      .send({ name: 'festive' });
    expect(renamed.body.name).toBe('festive');
    expect((await api().delete(`${base}/tags/${created.body.id}`).set(owner.auth)).status).toBe(204);
    expect((await api().get(`${base}/tags`).set(owner.auth)).body.tags).toHaveLength(0);
    expect(
      await AuditLog.countDocuments({ action: { $in: ['TAG_CREATED', 'TAG_RENAMED', 'TAG_DELETED'] } }),
    ).toBe(3);
  });
});

describe('P-19 archive or unarchive', () => {
  it('archives (PR-04), makes it read-only (PR-02 on every write) and unarchives (PR-05)', async () => {
    const { owner, member, base } = await setup();
    const project = await createProject(base, owner, 'Q3 Brand Film');

    const memberTry = await api().post(`${base}/projects/${project.id}/archive`).set(member.auth);
    expect(memberTry.body.messageId).toBe('GEN-03');

    const archived = await api().post(`${base}/projects/${project.id}/archive`).set(owner.auth);
    expect(archived.body).toMatchObject({ messageId: 'PR-04', message: 'Q3 Brand Film archived.' });

    const edit = await api()
      .patch(`${base}/projects/${project.id}`)
      .set(owner.auth)
      .send({ rev: 0, name: 'Nope' });
    expect(edit.status).toBe(409);
    expect(edit.body.messageId).toBe('PR-02');
    const folder = await api()
      .post(`${base}/projects/${project.id}/folders`)
      .set(owner.auth)
      .send({ name: 'New' });
    expect(folder.body.messageId).toBe('PR-02');

    const read = await api().get(`${base}/projects/${project.id}`).set(owner.auth);
    expect(read.body).toMatchObject({
      state: 'archived',
      readOnly: true,
      readOnlyNotice: { messageId: 'PR-02' },
    });
    expect((await api().get(`${base}/projects/${project.id}/folders`).set(owner.auth)).status).toBe(200);

    const archivedList = await api().get(`${base}/projects`).query({ state: 'archived' }).set(owner.auth);
    expect(archivedList.body.items).toHaveLength(1);

    const back = await api().post(`${base}/projects/${project.id}/unarchive`).set(owner.auth);
    expect(back.body.messageId).toBe('PR-05');
    expect(
      await AuditLog.countDocuments({ action: { $in: ['PROJECT_ARCHIVED', 'PROJECT_UNARCHIVED'] } }),
    ).toBe(2);
  });
});

describe('P-20 delete or restore a project', () => {
  it('needs the exact name (PR-14), then moves to Trash (PR-07); BR-20.1 it is then not found', async () => {
    const { owner, base } = await setup();
    const project = await createProject(base, owner, 'Old Campaign');
    const url = `${base}/projects/${project.id}`;

    const wrong = await api().post(`${url}/trash`).set(owner.auth).send({ confirmName: 'old campaign' });
    expect(wrong.body).toMatchObject({ messageId: 'PR-14', field: 'confirmName' });

    const trashed = await api().post(`${url}/trash`).set(owner.auth).send({ confirmName: 'Old Campaign' });
    expect(trashed.body.messageId).toBe('PR-07');
    expect(trashed.body.message).toMatch(
      /^Old Campaign moved to Trash\. It will be permanently deleted on \d{2} \w{3} \d{4}\.$/,
    );

    expect((await api().get(url).set(owner.auth)).status).toBe(404);
    expect((await api().get(`${url}/folders`).set(owner.auth)).status).toBe(404);
    expect((await api().get(`${base}/projects`).set(owner.auth)).body.items).toHaveLength(0);

    const trash = await api().get(`${base}/trash`).set(owner.auth);
    expect(trash.body).toMatchObject({
      retentionDays: 30,
      items: [expect.objectContaining({ id: project.id, type: 'project' })],
    });
  });

  it('restores to the previous state (PR-08), or renames when the name was taken (PR-09)', async () => {
    const { owner, base } = await setup();
    const archivedOne = await createProject(base, owner, 'Archived One');
    await api().post(`${base}/projects/${archivedOne.id}/archive`).set(owner.auth);
    await api()
      .post(`${base}/projects/${archivedOne.id}/trash`)
      .set(owner.auth)
      .send({ confirmName: 'Archived One' });
    const restored = await api().post(`${base}/projects/${archivedOne.id}/restore`).set(owner.auth);
    expect(restored.body).toMatchObject({ messageId: 'PR-08', project: { state: 'archived' } });

    const first = await createProject(base, owner, 'Festive Push');
    await api()
      .post(`${base}/projects/${first.id}/trash`)
      .set(owner.auth)
      .send({ confirmName: 'Festive Push' });
    await createProject(base, owner, 'Festive Push');
    const renamed = await api().post(`${base}/projects/${first.id}/restore`).set(owner.auth);
    expect(renamed.body.message).toBe(
      'A project named “Festive Push” already exists, so we restored this one as “Festive Push (restored)”.',
    );
    expect(renamed.body.project.name).toBe('Festive Push (restored)');
  });

  it('the clean-up job purges projects (and folders) after CFG-18, and only those', async () => {
    const { workspace, owner, base } = await setup();
    const due = await createProject(base, owner, 'Purge Me');
    const notDue = await createProject(base, owner, 'Keep Me');
    await api().post(`${base}/projects/${due.id}/folders`).set(owner.auth).send({ name: 'Inside' });
    for (const [p, name] of [
      [due, 'Purge Me'],
      [notDue, 'Keep Me'],
    ] as const) {
      await api().post(`${base}/projects/${p.id}/trash`).set(owner.auth).send({ confirmName: name });
    }
    await Project.updateOne(
      { workspaceId: workspace._id, _id: due.id },
      { $set: { purgeAt: new Date(Date.now() - 1000) } },
    );

    expect(await runCleanup()).toMatchObject({ uploadsExpired: 0, projectsPurged: 1 });
    expect(await Project.countDocuments({ workspaceId: workspace._id, _id: due.id })).toBe(0);
    expect(await Folder.countDocuments({ workspaceId: workspace._id, projectId: due.id })).toBe(0);
    expect(await Project.countDocuments({ workspaceId: workspace._id, _id: notDue.id })).toBe(1);
    expect(await AuditLog.countDocuments({ action: 'PROJECT_PURGED', actorType: 'system' })).toBe(1);
  });

  it('registers the repeating clean-up job (CFG-77)', async () => {
    await scheduleCleanup();
    const schedulers = await getQueue('cleanup').getJobSchedulers();
    expect(schedulers).toHaveLength(1);
    expect(schedulers[0]?.every).toBe(3_600_000);
  });
});
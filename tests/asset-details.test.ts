// File: tests/asset-details.test.ts

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cfg } from '../src/config/cfg.service.js';
import { PlatformSetting } from '../src/config/platform-setting.model.js';
import { AssetVersion } from '../src/modules/assets/asset-version.model.js';
import { Asset } from '../src/modules/assets/asset.model.js';
import { AuditLog } from '../src/modules/audit/audit.model.js';
import { closeQueues } from '../src/queues/queues.js';

import { processVersion, uploadAsset } from './helpers/assets.js';
import { connectTestServices, disconnectTestServices, resetTestData } from './helpers/db.js';
import { startFakeClamd, type FakeClamd } from './helpers/fake-clamd.js';
import { addMember, makeUser, makeWorkspace, type TestUser } from './helpers/factories.js';
import { pngImage, psdFile } from './helpers/fixtures.js';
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
  return { workspace, owner, base, projectId: project.body.project.id as string };
}

async function asset(base: string, user: TestUser, projectId: string, name = 'hero.png', bytes?: Buffer) {
  const data = await uploadAsset(app, base, user, projectId, name, bytes ?? (await pngImage(120, 90)));
  await processVersion(data);
  return data;
}

const revOf = async (workspaceId: string, assetId: string) =>
  (await Asset.findOne({ workspaceId, _id: assetId }).lean())!.rev ?? 0;

const fields = (res: request.Response) =>
  Object.fromEntries(
    (res.body.fields as { field: string; messageId: string }[]).map((f) => [f.field, f.messageId]),
  );

async function approve(workspaceId: string, data: { assetId: string; versionId: string }) {
  await AssetVersion.updateOne({ workspaceId, _id: data.versionId }, { $set: { reviewState: 'approved' } });
  await Asset.updateOne({ workspaceId, _id: data.assetId }, { $set: { reviewState: 'approved' } });
}

describe('P-29 UTM rules and templates', () => {
  it('AC-29.1: Members get GEN-03; Owners see the defaults', async () => {
    const { workspace, owner, base } = await setup();
    const member = await makeUser();
    await addMember(workspace._id, member, 'member');
    const denied = await api().get(`${base}/utm-rules`).set(member.auth);
    expect(denied.status).toBe(403);
    expect(denied.body.messageId).toBe('GEN-03');

    const res = await api().get(`${base}/utm-rules`).set(owner.auth);
    expect(res.body.rules).toMatchObject({
      separator: '_',
      lowerCase: true,
      listMode: 'warn',
      duplicateWarning: true,
      required: ['utm_source', 'utm_medium', 'utm_campaign'],
      templates: [],
    });
    expect(res.body.rules.sources).toContain('facebook');
  });

  it('normalises list values, refuses duplicates (UT-03), keeps utm_source required, checks rev', async () => {
    const { owner, base } = await setup();
    const { rules } = (await api().get(`${base}/utm-rules`).set(owner.auth)).body as {
      rules: { rev: number };
    };
    const dup = await api()
      .put(`${base}/utm-rules`)
      .set(owner.auth)
      .send({ rev: rules.rev, sources: ['Face Book', 'face_book'] });
    expect(dup.status).toBe(400);
    expect(fields(dup)).toEqual({ 'sources.1': 'UT-03' });
    expect(dup.body.fields[0].message).toBe('“face_book” is already in the list.');

    const ok = await api()
      .put(`${base}/utm-rules`)
      .set(owner.auth)
      .send({
        rev: rules.rev,
        sources: ['Face Book', 'Instagram'],
        required: ['utm_campaign'],
        listMode: 'block',
      });
    expect(ok.body.rules).toMatchObject({
      sources: ['face_book', 'instagram'],
      required: ['utm_source', 'utm_campaign'],
      listMode: 'block',
    });
    expect(ok.body.messageId).toBe('GEN-11');

    const stale = await api()
      .put(`${base}/utm-rules`)
      .set(owner.auth)
      .send({ rev: rules.rev, lowerCase: false });
    expect(stale.body.messageId).toBe('GEN-05');
    expect(await AuditLog.countDocuments({ action: 'UTM_RULES_CHANGED' })).toBe(1);
  });

  it('templates: AC-29.2 unknown placeholder (UT-01), unique names, one default, delete', async () => {
    const { owner, base } = await setup();
    let rev = (await api().get(`${base}/utm-rules`).set(owner.auth)).body.rules.rev as number;
    const bad = await api()
      .post(`${base}/utm-rules/templates`)
      .set(owner.auth)
      .send({ rev, name: 'Launch', patterns: { utm_campaign: '{brand}_{yyyymm}' } });
    expect(bad.status).toBe(400);
    expect(bad.body.fields[0]).toMatchObject({
      field: 'patterns.utm_campaign',
      messageId: 'UT-01',
      message:
        'Unknown placeholder {brand}. Use one of: {project}, {client}, {asset_name}, {platform}, {format}, {language}, {yyyymm}.',
    });

    const first = await api()
      .post(`${base}/utm-rules/templates`)
      .set(owner.auth)
      .send({
        rev,
        name: 'Launch',
        patterns: { utm_campaign: '{client}_{project}_{yyyymm}', utm_content: '{asset_name}' },
      });
    expect(first.status).toBe(201);
    expect(first.body.rules.templates[0]).toMatchObject({ name: 'Launch', isDefault: true });
    rev = first.body.rules.rev as number;

    const same = await api()
      .post(`${base}/utm-rules/templates`)
      .set(owner.auth)
      .send({ rev, name: 'launch' });
    expect(fields(same)).toEqual({ name: 'FD-28' });

    const second = await api()
      .post(`${base}/utm-rules/templates`)
      .set(owner.auth)
      .send({ rev, name: 'Always on' });
    rev = second.body.rules.rev as number;
    const secondId = (second.body.rules.templates as { id: string; name: string }[]).find(
      (t) => t.name === 'Always on',
    )!.id;
    const def = await api()
      .patch(`${base}/utm-rules/templates/${secondId}`)
      .set(owner.auth)
      .send({ rev, isDefault: true });
    expect(
      (def.body.rules.templates as { name: string; isDefault: boolean }[])
        .filter((t) => t.isDefault)
        .map((t) => t.name),
    ).toEqual(['Always on']);
    const del = await api()
      .delete(`${base}/utm-rules/templates/${secondId}`)
      .set(owner.auth)
      .send({ rev: def.body.rules.rev });
    expect(del.body.rules.templates).toEqual([expect.objectContaining({ name: 'Launch', isDefault: true })]);
  });
});

describe('P-25 asset details', () => {
  it('saves details with exact field messages, rev check and audit', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const a = await asset(base, owner, projectId);
    const path = `${base}/assets/${a.assetId}/details`;
    let rev = await revOf(workspace._id, a.assetId);

    const bad = await api()
      .put(path)
      .set(owner.auth)
      .send({
        rev,
        headline: 'x'.repeat(256),
        cta: 'Other',
        landingUrl: 'javascript:alert(1)',
        language: 'Klingon',
        tags: ['ok', 'not ok!'],
        customFields: [
          { name: 'SKU', value: '1' },
          { name: 'sku', value: '2' },
        ],
      });
    expect(bad.status).toBe(400);
    expect(fields(bad)).toEqual({
      headline: 'FD-08',
      ctaOther: 'FD-06',
      landingUrl: 'FD-09',
      language: 'FD-23',
      tags: 'FD-24',
      'customFields.1.name': 'AD-03',
    });

    const ok = await api()
      .put(path)
      .set(owner.auth)
      .send({
        rev,
        headline: '  Big Diwali Sale  ',
        primaryText: 'Line one\nLine two',
        cta: 'Shop now',
        landingUrl: 'http://brand.in/offer',
        language: 'Hindi',
        platforms: ['Instagram', 'Facebook'],
        format: 'Reel',
        tags: ['Diwali Sale'],
        internalNotes: 'Client wants gold',
      });
    expect(ok.status).toBe(200);
    expect(ok.body.details).toMatchObject({
      headline: 'Big Diwali Sale',
      primaryText: 'Line one\nLine two',
      cta: 'Shop now',
      language: 'Hindi',
    });
    expect(ok.body.tags).toEqual(['diwali-sale']);
    // http:// saves with the FD-10 warning.
    expect(ok.body.warnings).toEqual([expect.objectContaining({ field: 'landingUrl', messageId: 'FD-10' })]);
    const audit = await AuditLog.findOne({ action: 'ASSET_DETAILS_UPDATED' }).lean();
    expect(audit?.metadata).toMatchObject({ changes: { headline: { from: '', to: 'Big Diwali Sale' } } });

    const stale = await api().put(path).set(owner.auth).send({ rev, headline: 'Other' });
    expect(stale.body.messageId).toBe('GEN-05');
    rev = ok.body.asset.rev as number;
    expect((await api().put(path).set(owner.auth).send({ rev, headline: 'Other' })).status).toBe(200);

    // Library search finds the headline (P-24 step 3).
    const found = await api()
      .get(`${base}/projects/${projectId}/assets`)
      .query({ q: 'other' })
      .set(owner.auth);
    expect(found.body.items).toHaveLength(1);
  });

  it('AC-25.1: a headline change on an Approved version asks AD-01, then sends it back to review', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const a = await asset(base, owner, projectId);
    await approve(workspace._id, a);
    const path = `${base}/assets/${a.assetId}/details`;
    const rev = await revOf(workspace._id, a.assetId);

    const ask = await api().put(path).set(owner.auth).send({ rev, headline: 'New headline' });
    expect(ask.status).toBe(409);
    expect(ask.body).toMatchObject({
      messageId: 'AD-01',
      message:
        'This version is approved. Changing headline will send it back for client review, and the client will need to approve it again.',
    });

    const done = await api()
      .put(path)
      .set(owner.auth)
      .send({ rev, headline: 'New headline', confirmResetApproval: true });
    expect(done.status).toBe(200);
    expect(done.body.asset.reviewState).toBe('not_in_review');
    expect(
      (await AssetVersion.findOne({ workspaceId: workspace._id, _id: a.versionId }).lean())?.reviewState,
    ).toBe('not_in_review');
    expect(await AuditLog.countDocuments({ action: 'DETAILS_CHANGED_AFTER_APPROVAL' })).toBe(1);
  });

  it('AC-25.2: changing tags on an Approved asset does not ask', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const a = await asset(base, owner, projectId);
    await approve(workspace._id, a);
    const res = await api()
      .put(`${base}/assets/${a.assetId}/details`)
      .set(owner.auth)
      .send({ rev: await revOf(workspace._id, a.assetId), tags: ['final'], language: 'Tamil' });
    expect(res.status).toBe(200);
    expect(res.body.asset.reviewState).toBe('approved');
  });

  it('dimensions can be typed only for files with no preview (FF-23)', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const psd = await asset(base, owner, projectId, 'layout.psd', psdFile());
    const page = await api().get(`${base}/assets/${psd.assetId}/details`).set(owner.auth);
    expect(page.body.mediaEditable).toBe(true);
    const bad = await api()
      .put(`${base}/assets/${psd.assetId}/details`)
      .set(owner.auth)
      .send({ rev: await revOf(workspace._id, psd.assetId), manualMedia: { width: 0, height: 1350 } });
    expect(fields(bad)).toEqual({ 'manualMedia.width': 'FD-29' });
    const ok = await api()
      .put(`${base}/assets/${psd.assetId}/details`)
      .set(owner.auth)
      .send({ rev: await revOf(workspace._id, psd.assetId), manualMedia: { width: 1080, height: 1350 } });
    expect(ok.body.media).toMatchObject({ width: 1080, height: 1350, source: 'manual' });

    const png = await asset(base, owner, projectId);
    const ignored = await api()
      .put(`${base}/assets/${png.assetId}/details`)
      .set(owner.auth)
      .send({ rev: await revOf(workspace._id, png.assetId), manualMedia: { width: 5, height: 5 } });
    expect(ignored.body.media).toMatchObject({ width: 120, height: 90, source: 'file' });
  });
});

describe('P-30 UTM builder', () => {
  async function withLanding(landingUrl = 'https://brand.in/offer?ref=ig#top') {
    const ctx = await setup();
    const a = await asset(ctx.base, ctx.owner, ctx.projectId);
    await api()
      .put(`${ctx.base}/assets/${a.assetId}/details`)
      .set(ctx.owner.auth)
      .send({ rev: await revOf(ctx.workspace._id, a.assetId), landingUrl, platforms: ['Instagram'] });
    return { ...ctx, a, utm: `${ctx.base}/assets/${a.assetId}/utm` };
  }

  it('UT-05 without a landing URL', async () => {
    const { owner, base, projectId } = await setup();
    const a = await asset(base, owner, projectId);
    const res = await api().get(`${base}/assets/${a.assetId}/utm`).set(owner.auth);
    expect(res.body.notice).toMatchObject({ messageId: 'UT-05' });
  });

  it('fills the default template; AC-30.1 normalises with UT-11; AC-30.2 keeps ?ref and #top', async () => {
    const { owner, base, a, utm } = await withLanding();
    const rules = (await api().get(`${base}/utm-rules`).set(owner.auth)).body.rules as { rev: number };
    await api()
      .post(`${base}/utm-rules/templates`)
      .set(owner.auth)
      .send({
        rev: rules.rev,
        name: 'Launch',
        patterns: {
          utm_source: '{platform}',
          utm_campaign: '{client}_{project}_{yyyymm}',
          utm_content: '{asset_name}',
        },
      });

    const page = await api().get(utm).set(owner.auth);
    const month = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7).replace('-', '');
    expect(page.body.values).toMatchObject({
      utm_source: 'instagram',
      utm_campaign: `acme_foods_diwali_launch_${month}`,
      utm_content: 'hero',
    });

    const preview = await api()
      .post(`${utm}/preview`)
      .set(owner.auth)
      .send({
        values: { utm_source: 'Facebook ', utm_medium: 'paid_social', utm_campaign: 'Diwali Sale 2026!' },
      });
    expect(preview.body.values).toMatchObject({ utm_source: 'facebook', utm_campaign: 'diwali_sale_2026' });
    expect(preview.body.adjustments[0]).toMatchObject({
      field: 'utm_source',
      messageId: 'UT-11',
      message: 'Adjusted to match your workspace rules: Facebook → facebook',
    });
    expect(preview.body.finalUrl).toBe(
      'https://brand.in/offer?ref=ig&utm_source=facebook&utm_medium=paid_social&utm_campaign=diwali_sale_2026#top',
    );

    const save = await api()
      .put(utm)
      .set(owner.auth)
      .send({
        rev: page.body.rev,
        values: { utm_source: 'Facebook ', utm_medium: 'paid_social', utm_campaign: 'Diwali Sale 2026!' },
      });
    expect(save.status).toBe(200);
    expect(save.body.utm.finalUrl).toBe(preview.body.finalUrl);
    expect(await AuditLog.countDocuments({ action: 'UTM_SAVED' })).toBe(1);

    // BR-30.6: a new landing URL rebuilds the final URL (AD-05).
    const changed = await api()
      .put(`${base}/assets/${a.assetId}/details`)
      .set(owner.auth)
      .send({ rev: save.body.rev, landingUrl: 'https://brand.in/new?utm_source=old' });
    expect((changed.body.notices as { messageId: string }[]).map((n) => n.messageId)).toEqual([
      'GEN-11',
      'AD-05',
    ]);
    expect(changed.body.utm.finalUrl).toBe(
      'https://brand.in/new?utm_source=facebook&utm_medium=paid_social&utm_campaign=diwali_sale_2026',
    );

    // AC-29.3: switching lower case off later doesn't rewrite saved values.
    const r = (await api().get(`${base}/utm-rules`).set(owner.auth)).body.rules as { rev: number };
    await api().put(`${base}/utm-rules`).set(owner.auth).send({ rev: r.rev, lowerCase: false });
    expect((await api().get(utm).set(owner.auth)).body.saved.utm_source).toBe('facebook');
  });

  it('UT-08 required, UT-12 too long, UT-09 replace existing tags, UT-10 duplicate', async () => {
    const { workspace, owner, base, projectId, utm } = await withLanding('https://brand.in/?utm_source=old');
    let rev = await revOf(workspace._id, (await Asset.findOne({ workspaceId: workspace._id }).lean())!._id);

    const missing = await api()
      .put(utm)
      .set(owner.auth)
      .send({ rev, values: { utm_source: 'facebook' } });
    expect(fields(missing)).toEqual({ utm_medium: 'UT-08', utm_campaign: 'UT-08' });
    expect(missing.body.fields[0].message).toBe("utm_medium is required by your workspace's UTM rules.");

    const values = { utm_source: 'facebook', utm_medium: 'cpc', utm_campaign: 'diwali' };
    const replace = await api().put(utm).set(owner.auth).send({ rev, values });
    expect(replace.status).toBe(409);
    expect(replace.body).toMatchObject({ messageId: 'UT-09', params: { existing: 'utm_source' } });
    const saved = await api().put(utm).set(owner.auth).send({ rev, values, replaceExisting: true });
    expect(saved.body.utm.finalUrl).toBe(
      'https://brand.in/?utm_source=facebook&utm_medium=cpc&utm_campaign=diwali',
    );
    rev = saved.body.rev as number;

    // Another asset with the same 5 values: UT-10, then Save anyway.
    const b = await asset(base, owner, projectId, 'story.png');
    await api()
      .put(`${base}/assets/${b.assetId}/details`)
      .set(owner.auth)
      .send({ rev: await revOf(workspace._id, b.assetId), landingUrl: 'https://brand.in/b' });
    const bRev = await revOf(workspace._id, b.assetId);
    const dup = await api()
      .put(`${base}/assets/${b.assetId}/utm`)
      .set(owner.auth)
      .send({ rev: bRev, values });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({
      messageId: 'UT-10',
      message: 'Another asset (hero in Diwali Launch) already uses this exact UTM combination. Save anyway?',
    });
    expect(
      (
        await api()
          .put(`${base}/assets/${b.assetId}/utm`)
          .set(owner.auth)
          .send({ rev: bRev, values, confirmDuplicate: true })
      ).status,
    ).toBe(200);

    const long = await api()
      .put(utm)
      .set(owner.auth)
      .send({
        rev,
        values: { ...values, utm_content: 'a'.repeat(100), utm_term: 'b'.repeat(100) },
        replaceExisting: true,
      });
    expect(long.status).toBe(200);
    const tooLong = await api()
      .put(`${base}/assets/${b.assetId}/details`)
      .set(owner.auth)
      .send({
        rev: await revOf(workspace._id, b.assetId),
        landingUrl: `https://brand.in/${'x'.repeat(1990)}`,
      });
    expect(tooLong.status).toBe(200);
    const page = await api().get(`${base}/assets/${b.assetId}/utm`).set(owner.auth);
    const res = await api()
      .post(`${base}/assets/${b.assetId}/utm/preview`)
      .set(owner.auth)
      .send({ values: page.body.values });
    expect(res.body.errors[0]).toMatchObject({ field: 'finalUrl', messageId: 'UT-12' });
  });

  it('AC-30.3: in Block mode "fb" can\'t be saved through the form, bulk edit or the API', async () => {
    const { workspace, owner, base, projectId, a, utm } = await withLanding();
    const rules = (await api().get(`${base}/utm-rules`).set(owner.auth)).body.rules as { rev: number };
    await api().put(`${base}/utm-rules`).set(owner.auth).send({ rev: rules.rev, listMode: 'block' });
    const rev = await revOf(workspace._id, a.assetId);
    const values = { utm_source: 'fb', utm_medium: 'cpc', utm_campaign: 'x' };

    const form = await api().put(utm).set(owner.auth).send({ rev, values });
    expect(fields(form)).toEqual({ utm_source: 'UT-07' });
    expect(form.body.fields[0].message).toBe("“fb” isn't an allowed source. Choose a value from the list.");

    const bulk = await api()
      .post(`${base}/projects/${projectId}/assets/bulk-edit`)
      .set(owner.auth)
      .send({ rows: [{ assetId: a.assetId, rev, changes: values }], confirmWarnings: true });
    expect(bulk.status).toBe(422);
    expect(bulk.body).toMatchObject({ messageId: 'BE-02' });
    expect(fields(bulk)).toEqual({ [`${a.assetId}.utm_source`]: 'UT-07' });
  });
});

describe('P-26 bulk edit', () => {
  async function three() {
    const ctx = await setup();
    const rows = [];
    for (const n of ['a.png', 'b.png', 'c.png'])
      rows.push(await asset(ctx.base, ctx.owner, ctx.projectId, n));
    return {
      ...ctx,
      ids: rows.map((r) => r.assetId),
      rows,
      bulk: `${ctx.base}/projects/${ctx.projectId}/assets/bulk-edit`,
    };
  }
  const revs = async (workspaceId: string, ids: string[]) =>
    Promise.all(ids.map((id) => revOf(workspaceId, id)));

  it('AC-26.1: one bad cell saves nothing and marks that cell (BE-02)', async () => {
    const { workspace, owner, ids, bulk } = await three();
    const r = await revs(workspace._id, ids);
    const res = await api()
      .post(bulk)
      .set(owner.auth)
      .send({
        rows: [
          { assetId: ids[0], rev: r[0], changes: { headline: 'One', landingUrl: 'https://brand.in/a' } },
          { assetId: ids[1], rev: r[1], changes: { headline: 'Two', landingUrl: 'not a url' } },
          { assetId: ids[2], rev: r[2], changes: { headline: 'Three' } },
        ],
      });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      messageId: 'BE-02',
      message: '1 cells have problems. Fix the cells marked in red, then save. Nothing has been saved yet.',
    });
    expect(fields(res)).toEqual({ [`${ids[1]}.landingUrl`]: 'FD-09' });
    expect(await Asset.countDocuments({ workspaceId: workspace._id, 'details.headline': { $ne: '' } })).toBe(
      0,
    );
  });

  it('AC-26.2: a row changed meanwhile is skipped (BE-04); the rest save; unknown columns are ignored', async () => {
    const { workspace, owner, base, projectId, ids, bulk } = await three();
    const r = await revs(workspace._id, ids);
    // Someone else edits the second asset.
    await api()
      .patch(`${base}/assets/${ids[1]}`)
      .set(owner.auth)
      .send({ rev: r[1], name: 'Renamed by Ravi' });

    const res = await api()
      .post(bulk)
      .set(owner.auth)
      .send({
        rows: ids.map((id, i) => ({
          assetId: id,
          rev: r[i],
          changes: {
            headline: `H${i}`,
            landingUrl: `https://brand.in/${i}`,
            tags: 'diwali, reels',
            internalNotes: 'ignored',
            utm_source: 'facebook',
            utm_medium: 'cpc',
            utm_campaign: `c${i}`,
          },
        })),
      });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      messageId: 'BE-04',
      message:
        "2 assets updated. 1 assets were changed by someone else while you were editing and were not saved. They're highlighted; select Load latest for these rows to review them.",
      skipped: [{ assetId: ids[1], name: 'Renamed by Ravi' }],
    });
    const first = await Asset.findOne({ workspaceId: workspace._id, _id: ids[0] }).lean();
    expect(first?.details).toMatchObject({ headline: 'H0', internalNotes: '' });
    expect(first?.utm).toMatchObject({ utm_source: 'facebook', utm_campaign: 'c0' });

    const grid = await api()
      .get(`${base}/projects/${projectId}/assets/bulk`)
      .query({ ids: ids.join(',') })
      .set(owner.auth);
    expect(grid.body.rows[0].values).toMatchObject({
      headline: 'H0',
      tags: ['diwali', 'reels'],
      utm_campaign: 'c0',
    });
    expect(await AuditLog.countDocuments({ action: 'BULK_EDIT' })).toBe(1);
  });

  it('BE-06 warnings and BE-05 approved assets ask first; BE-01 above CFG-38', async () => {
    const { workspace, owner, ids, bulk, rows } = await three();
    await approve(workspace._id, rows[0]!);
    const r = await revs(workspace._id, ids);
    const body = {
      rows: [
        { assetId: ids[0], rev: r[0], changes: { headline: 'New' } },
        { assetId: ids[1], rev: r[1], changes: { landingUrl: 'http://brand.in/x' } },
      ],
    };
    const warn = await api().post(bulk).set(owner.auth).send(body);
    expect(warn.status).toBe(409);
    expect(warn.body).toMatchObject({
      messageId: 'BE-06',
      message: '1 cells have warnings (shown in yellow). Save anyway?',
    });

    const approved = await api()
      .post(bulk)
      .set(owner.auth)
      .send({ ...body, confirmWarnings: true });
    expect(approved.body).toMatchObject({ messageId: 'BE-05', params: { n: 1 } });

    const ok = await api()
      .post(bulk)
      .set(owner.auth)
      .send({ ...body, confirmWarnings: true, confirmResetApproval: true });
    expect(ok.body).toMatchObject({ messageId: 'BE-03', message: '2 assets updated.' });
    expect((await Asset.findOne({ workspaceId: workspace._id, _id: ids[0] }).lean())?.reviewState).toBe(
      'not_in_review',
    );

    await setCfg('CFG-38', 2);
    const many = await api()
      .post(bulk)
      .set(owner.auth)
      .send({ rows: ids.map((id) => ({ assetId: id, rev: 0, changes: {} })) });
    expect(many.body).toMatchObject({
      messageId: 'BE-01',
      message: 'You selected 3 assets. Bulk edit works on up to 2 at a time.',
    });
  });
});

describe('Review page shows details as plain text (AC-25.3)', () => {
  it('returns the headline exactly as typed, only when the link shows details', async () => {
    const { workspace, owner, base, projectId } = await setup();
    const a = await asset(base, owner, projectId);
    await api()
      .put(`${base}/assets/${a.assetId}/details`)
      .set(owner.auth)
      .send({
        rev: await revOf(workspace._id, a.assetId),
        headline: '<script>alert(1)</script>',
        internalNotes: 'secret',
      });
    const links = `${base}/projects/${projectId}/review-links`;
    const created = await api()
      .post(links)
      .set(owner.auth)
      .send({ targetType: 'assets', assetIds: [a.assetId] });
    const token = (created.body.url as string).split('/r/')[1]!;
    const agent = request.agent(app);
    await agent.post(`/api/v1/review/${token}/identity`).send({ name: 'Priya Shah', email: 'p@c.in' });
    const viewer = await agent.get(`/api/v1/review/${token}/assets/${a.assetId}`);
    expect(viewer.body.details.headline).toBe('<script>alert(1)</script>');
    expect(JSON.stringify(viewer.body)).not.toContain('secret');

    const hidden = await api()
      .post(links)
      .set(owner.auth)
      .send({ targetType: 'assets', assetIds: [a.assetId], showDetails: false });
    const token2 = (hidden.body.url as string).split('/r/')[1]!;
    const agent2 = request.agent(app);
    await agent2.post(`/api/v1/review/${token2}/identity`).send({ name: 'Priya Shah', email: 'p@c.in' });
    expect((await agent2.get(`/api/v1/review/${token2}/assets/${a.assetId}`)).body.details).toBeNull();
  });
});
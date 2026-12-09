// File: src/modules/review-links/review-link.service.ts

import { hash as argonHash } from '@node-rs/argon2';
import type { ClientSession } from 'mongoose';

import { cfg } from '../../config/cfg.service.js';
import { allowedOrigins, env } from '../../config/env.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { forbidden, notFound, revisionConflict } from '../../errors/http-errors.js';
import { decryptSecret, encryptSecret, hashSecret } from '../../lib/crypto.js';
import type { PermissionScope } from '../../permissions/matrix.js';
import type { PlanCode, ReviewLinkState, ReviewLinkTarget } from '../../shared/enums/index.js';
import { formatMessage, type MessageId, type MessageParams } from '../../shared/messages/index.js';
import { formatIstDateTime, startOfIstDay } from '../../utils/dates.js';
import { newToken } from '../../utils/id.js';
import { checkAssetsForLink, countReviewableAssets } from '../assets/review-access.service.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { requireReadableProject, requireWritableProject } from '../projects/project.service.js';
import { displayName, findUsersByIds } from '../users/user.service.js';
import { findWorkspaceForReview } from '../workspaces/workspace.service.js';

import { effectiveLinkState, refreshReviewCoverage } from './review-link-state.service.js';
import { ReviewLink, type ReviewLinkDoc } from './review-link.model.js';
import { ReviewerSession } from './reviewer-session.model.js';

/**
 * Review links, team side: create (P-31), edit and revoke (P-32), list and copy.
 * Every change re-applies "In review" to the project's current versions in the same
 * transaction (§4.7).
 */

const DAY_MS = 86_400_000;

export const hashLinkToken = (token: string) => hashSecret('link-token', token);
const appUrl = () => allowedOrigins[0] ?? env.APP_URL;
/** BR-31.1: https://{app-domain}/r/{token}, with no workspace, project or asset IDs. */
export const reviewUrlFor = (token: string) => `${appUrl()}/r/${token}`;

export const notice = (messageId: MessageId, params: MessageParams = {}) => ({
  messageId,
  message: formatMessage(messageId, params),
  params,
});

function fieldError(field: string, messageId: MessageId, params: MessageParams = {}): AppError {
  return new AppError({
    status: 400,
    code: 'VALIDATION_FAILED',
    messageId: 'GEN-09',
    params: { n: 1 },
    fields: [{ field, messageId, params }],
  });
}

/** "Expires on" day → the last moment of that day in IST. Checks FD-13 and FD-14. */
function expiryFromDate(expiresOn: string | undefined, workspaceSettings: Record<string, unknown>): Date {
  const today = startOfIstDay();
  const maxDays = cfg.get('CFG-46');
  let dayStart: Date;
  if (expiresOn) {
    const [y, m, d] = expiresOn.split('-').map(Number) as [number, number, number];
    dayStart = new Date(Date.UTC(y, m - 1, d) - 330 * 60_000);
  } else {
    dayStart = new Date(today.getTime() + cfg.getForWorkspace('CFG-45', workspaceSettings) * DAY_MS);
  }
  // P-31: after today; at most CFG-46 days ahead.
  if (dayStart.getTime() <= today.getTime()) throw fieldError('expiresOn', 'FD-13');
  if (dayStart.getTime() > today.getTime() + maxDays * DAY_MS)
    throw fieldError('expiresOn', 'FD-14', { max: maxDays });
  return new Date(dayStart.getTime() + DAY_MS - 1);
}

function checkDownloadLimit(limit: number | null | undefined): void {
  if (limit === null || limit === undefined) return;
  const max = cfg.get('CFG-48');
  if (limit < 1 || limit > max) throw fieldError('downloadLimit', 'FD-29', { min: 1, max });
}

const tooManyAssets = (n: number) =>
  new AppError({
    status: 422,
    code: 'TOO_MANY_ASSETS',
    messageId: 'RL-03',
    params: { max: cfg.get('CFG-50'), n },
  });
const noAssets = () => new AppError({ status: 422, code: 'NO_ASSETS', messageId: 'RL-01' });

/** RL-04: Active links (not yet expired) below the plan limit. */
async function checkPlanLimit(
  workspaceId: string,
  planCode: PlanCode,
  session?: ClientSession,
): Promise<void> {
  const plan = cfg.get('CFG-60')[planCode];
  if (plan.maxActiveReviewLinks === null) return;
  const active = await ReviewLink.countDocuments({
    workspaceId,
    state: 'active',
    expiresAt: { $gt: new Date() },
  }).session(session ?? null);
  if (active >= plan.maxActiveReviewLinks) {
    throw new AppError({
      status: 422,
      code: 'REVIEW_LINK_LIMIT',
      messageId: 'RL-04',
      params: { plan: plan.label, max: plan.maxActiveReviewLinks },
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

export interface ReviewLinkView {
  id: string;
  projectId: string;
  name: string;
  targetType: ReviewLinkTarget;
  /** How many assets the link shows now (Whole project: worked out each time, BR-31.2). */
  assetCount: number;
  state: ReviewLinkState;
  expiresAt: Date;
  hasPassword: boolean;
  allowDownload: boolean;
  downloadLimit: number | null;
  downloadCount: number;
  viewCount: number;
  lastOpenedAt: Date | null;
  showDetails: boolean;
  useBranding: boolean;
  /** Branding applies only on plans that include it (WS-05 on Free). */
  brandingAvailable: boolean;
  createdBy: { id: string; name: string };
  createdAt: Date;
  rev: number;
}

async function toViews(rows: ReviewLinkDoc[]): Promise<ReviewLinkView[]> {
  if (rows.length === 0) return [];
  const workspace = await findWorkspaceForReview(rows[0]!.workspaceId);
  const branding = workspace ? cfg.get('CFG-60')[workspace.planCode].branding : false;
  const users = await findUsersByIds(rows.map((r) => r.createdBy));
  return Promise.all(
    rows.map(async (r) => ({
      id: r._id,
      projectId: r.projectId,
      name: r.name ?? '',
      targetType: r.targetType,
      assetCount: await countReviewableAssets(
        r.workspaceId,
        r.projectId,
        r.targetType === 'project' ? 'all' : r.assetIds,
      ),
      state: effectiveLinkState(r),
      expiresAt: r.expiresAt,
      hasPassword: Boolean(r.passwordHash),
      allowDownload: r.allowDownload,
      downloadLimit: r.downloadLimit ?? null,
      downloadCount: r.downloadCount,
      viewCount: r.viewCount,
      lastOpenedAt: r.lastOpenedAt ?? null,
      showDetails: r.showDetails,
      useBranding: r.useBranding,
      brandingAvailable: branding,
      createdBy: { id: r.createdBy, name: displayName(users.get(r.createdBy)) },
      createdAt: r.createdAt,
      rev: r.rev ?? 0,
    })),
  );
}

/** Project → Review links (P-31 step 7). */
export async function listReviewLinks(workspaceId: string, projectId: string): Promise<ReviewLinkView[]> {
  await requireReadableProject(workspaceId, projectId);
  const rows = (await ReviewLink.find({ workspaceId, projectId })
    .sort({ createdAt: -1 })
    .limit(500)
    .lean()) as ReviewLinkDoc[];
  return toViews(rows);
}

async function loadLink(workspaceId: string, projectId: string, linkId: string): Promise<ReviewLinkDoc> {
  const link = (await ReviewLink.findOne({
    workspaceId,
    projectId,
    _id: linkId,
  }).lean()) as ReviewLinkDoc | null;
  if (!link) throw notFound('REVIEW_LINK_NOT_FOUND');
  return link;
}

export interface ReviewLinkDetail extends ReviewLinkView {
  /** Selected-assets links: the chosen assets (shown even if one is no longer ready). */
  assetIds: string[];
}

export async function getReviewLink(
  workspaceId: string,
  projectId: string,
  linkId: string,
): Promise<ReviewLinkDetail> {
  await requireReadableProject(workspaceId, projectId);
  const link = await loadLink(workspaceId, projectId, linkId);
  const [view] = await toViews([link]);
  return { ...view!, assetIds: link.assetIds ?? [] };
}

/** Copy again (P-31 step 7): the token is kept encrypted for this. */
export async function getReviewLinkUrl(
  workspaceId: string,
  projectId: string,
  linkId: string,
): Promise<string> {
  await requireReadableProject(workspaceId, projectId);
  const link = await loadLink(workspaceId, projectId, linkId);
  return reviewUrlFor(decryptSecret(link.tokenEncrypted));
}

// ---------------------------------------------------------------------------------------------
// P-31 Create
// ---------------------------------------------------------------------------------------------

export interface CreateLinkInput {
  workspaceId: string;
  projectId: string;
  userId: string;
  name: string;
  targetType: ReviewLinkTarget;
  assetIds: string[];
  expiresOn?: string | undefined;
  password?: string | undefined;
  allowDownload?: boolean | undefined;
  downloadLimit?: number | null | undefined;
  showDetails: boolean;
  useBranding: boolean;
  actor: AuditActor;
}

export interface CreatedLink {
  link: ReviewLinkView;
  url: string;
  notices: ReturnType<typeof notice>[];
  /** Assets left out because they aren't ready (RL-02). */
  skipped: { id: string; name: string }[];
}

export async function createReviewLink(input: CreateLinkInput): Promise<CreatedLink> {
  const project = await requireWritableProject(input.workspaceId, input.projectId);
  const workspace = await findWorkspaceForReview(input.workspaceId);
  if (!workspace) throw notFound('WORKSPACE_NOT_FOUND');

  let assetIds: string[] = [];
  let skipped: { id: string; name: string }[] = [];
  if (input.targetType === 'assets') {
    const unique = [...new Set(input.assetIds)];
    if (unique.length === 0) throw noAssets();
    if (unique.length > cfg.get('CFG-50')) throw tooManyAssets(unique.length);
    const checked = await checkAssetsForLink(input.workspaceId, input.projectId, unique);
    if (checked.missing.length > 0) throw notFound('ASSET_NOT_FOUND');
    assetIds = checked.ready;
    skipped = checked.notReady;
    if (assetIds.length === 0) {
      // Nothing left to share: the same RL-02 explains why.
      throw new AppError({
        status: 422,
        code: 'NO_READY_ASSETS',
        messageId: 'RL-02',
        params: { n: skipped.length, names: skipped.map((a) => a.name).join(', ') },
      });
    }
  }
  const expiresAt = expiryFromDate(input.expiresOn, workspace.settings);
  const allowDownload = input.allowDownload ?? cfg.getForWorkspace('CFG-47', workspace.settings);
  checkDownloadLimit(input.downloadLimit);
  await checkPlanLimit(input.workspaceId, workspace.planCode);

  const token = newToken(32);
  const passwordHash = input.password ? await argonHash(input.password) : null;

  const created = await withTransaction(async (session) => {
    await checkPlanLimit(input.workspaceId, workspace.planCode, session);
    const [row] = await ReviewLink.create(
      [
        {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          name: input.name,
          targetType: input.targetType,
          assetIds,
          tokenHash: hashLinkToken(token),
          tokenEncrypted: encryptSecret(token),
          expiresAt,
          passwordHash,
          allowDownload,
          downloadLimit: allowDownload ? (input.downloadLimit ?? null) : null,
          showDetails: input.showDetails,
          useBranding: input.useBranding,
          createdBy: input.userId,
        },
      ],
      { session },
    );
    if (!row) throw new Error('Review link was not created');
    await refreshReviewCoverage(input.workspaceId, input.projectId, session);
    await recordAudit(
      input.actor,
      {
        action: 'REVIEW_LINK_CREATED',
        workspaceId: input.workspaceId,
        entityType: 'review_link',
        entityId: row._id,
        metadata: {
          projectId: input.projectId,
          name: input.name ?? '',
          targetType: input.targetType,
          assets: assetIds.length,
          // Asset history (P-42): which assets were added. A Whole-project link covers them all.
          assetIds,
          expiresAt,
          password: Boolean(passwordHash),
          allowDownload,
        },
      },
      session,
    );
    return row.toObject();
  });

  const notices = [notice('RL-05')];
  if (skipped.length > 0) {
    notices.push(notice('RL-02', { n: skipped.length, names: skipped.map((a) => a.name).join(', ') }));
  }
  if (input.targetType === 'project') notices.push(notice('RL-13', { project: project.name }));
  const [view] = await toViews([created]);
  return { link: view!, url: reviewUrlFor(token), notices, skipped };
}

// ---------------------------------------------------------------------------------------------
// P-32 Edit and revoke
// ---------------------------------------------------------------------------------------------

interface ManageInput {
  workspaceId: string;
  projectId: string;
  linkId: string;
  userId: string;
  scope: PermissionScope;
  actor: AuditActor;
}

async function loadManageable(input: ManageInput): Promise<ReviewLinkDoc> {
  await requireReadableProject(input.workspaceId, input.projectId);
  const link = await loadLink(input.workspaceId, input.projectId, input.linkId);
  // Owner and Admin: any link; Members: links they created (P-32 "Who").
  if (input.scope === 'own' && link.createdBy !== input.userId) throw forbidden();
  if (link.state === 'revoked') {
    throw new AppError({ status: 409, code: 'REVIEW_LINK_REVOKED', messageId: 'GEN-01' });
  }
  return link;
}

export interface UpdateLinkInput extends ManageInput {
  rev: number;
  name?: string | undefined;
  expiresOn?: string | undefined;
  password?: string | null | undefined;
  allowDownload?: boolean | undefined;
  downloadLimit?: number | null | undefined;
  showDetails?: boolean | undefined;
  useBranding?: boolean | undefined;
  addAssetIds?: string[] | undefined;
  removeAssetIds?: string[] | undefined;
}

/** Assets added to and removed from a Selected-assets link, for the asset history (P-42). */
function assetMoves(change: { from: unknown; to: unknown } | undefined) {
  if (!change) return {};
  const from = new Set(change.from as string[]);
  const to = new Set(change.to as string[]);
  return {
    addedAssetIds: [...to].filter((id) => !from.has(id)),
    removedAssetIds: [...from].filter((id) => !to.has(id)),
  };
}

export async function updateReviewLink(
  input: UpdateLinkInput,
): Promise<{ link: ReviewLinkView; skipped: { id: string; name: string }[] }> {
  const link = await loadManageable(input);
  const workspace = await findWorkspaceForReview(input.workspaceId);
  if (!workspace) throw notFound('WORKSPACE_NOT_FOUND');
  const project = await requireReadableProject(input.workspaceId, input.projectId);

  const set: Record<string, unknown> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const change = (field: string, from: unknown, to: unknown) => {
    if (JSON.stringify(from) === JSON.stringify(to)) return;
    set[field] = to;
    changes[field] = { from, to };
  };

  if (input.name !== undefined) change('name', link.name ?? '', input.name);
  if (input.showDetails !== undefined) change('showDetails', link.showDetails, input.showDetails);
  if (input.useBranding !== undefined) change('useBranding', link.useBranding, input.useBranding);

  // Downloads (RL-10: not below what's already been downloaded).
  const allowDownload = input.allowDownload ?? link.allowDownload;
  if (input.allowDownload !== undefined) change('allowDownload', link.allowDownload, input.allowDownload);
  if (input.downloadLimit !== undefined) {
    checkDownloadLimit(input.downloadLimit);
    if (input.downloadLimit !== null && input.downloadLimit < link.downloadCount) {
      throw new AppError({
        status: 422,
        code: 'DOWNLOAD_LIMIT_TOO_LOW',
        messageId: 'RL-10',
        field: 'downloadLimit',
        params: { count: link.downloadCount },
      });
    }
    change('downloadLimit', link.downloadLimit ?? null, allowDownload ? input.downloadLimit : null);
  }

  // Expiry: a future date makes an Expired link Active again, if the project is Active (step 3).
  let reactivated = false;
  if (input.expiresOn !== undefined) {
    const expiresAt = expiryFromDate(input.expiresOn, workspace.settings);
    change('expiresAt', link.expiresAt, expiresAt);
    if (effectiveLinkState(link) === 'expired' && project.state === 'active') {
      set.state = 'active';
      changes.state = { from: 'expired', to: 'active' };
      reactivated = true;
    }
  }

  // Assets (Selected-assets links only); removing keeps comments and decisions (BR-32.2).
  let skipped: { id: string; name: string }[] = [];
  if (link.targetType === 'assets' && (input.addAssetIds?.length || input.removeAssetIds?.length)) {
    let ids = [...(link.assetIds ?? [])];
    if (input.addAssetIds?.length) {
      const fresh = input.addAssetIds.filter((id) => !ids.includes(id));
      const checked = await checkAssetsForLink(input.workspaceId, input.projectId, fresh);
      if (checked.missing.length > 0) throw notFound('ASSET_NOT_FOUND');
      ids.push(...checked.ready);
      skipped = checked.notReady;
    }
    if (input.removeAssetIds?.length) {
      const remove = new Set(input.removeAssetIds);
      ids = ids.filter((id) => !remove.has(id));
    }
    if (ids.length === 0) throw noAssets();
    if (ids.length > cfg.get('CFG-50')) throw tooManyAssets(ids.length);
    change('assetIds', link.assetIds ?? [], ids);
  }

  // Password: a new one (or none) ends every reviewer session of this link (step 4, AC-32.2).
  let passwordChanged = false;
  if (input.password !== undefined) {
    set.passwordHash = input.password === null ? null : await argonHash(input.password);
    if (input.password !== null || link.passwordHash) {
      passwordChanged = true;
      changes.password = {
        from: link.passwordHash ? 'set' : 'none',
        to: input.password === null ? 'none' : 'changed',
      };
    } else {
      delete set.passwordHash;
    }
  }

  if (Object.keys(set).length === 0 && !passwordChanged) {
    if ((link.rev ?? 0) !== input.rev)
      throw revisionConflict({ name: 'Someone', time: formatIstDateTime(link.updatedAt) });
    const [view] = await toViews([link]);
    return { link: view!, skipped };
  }
  if (reactivated) await checkPlanLimit(input.workspaceId, workspace.planCode);

  const updated = await withTransaction(async (session) => {
    const row = (await ReviewLink.findOneAndUpdate(
      { workspaceId: input.workspaceId, _id: link._id, rev: input.rev, state: { $ne: 'revoked' } },
      { $set: set, ...(passwordChanged ? { $inc: { passwordVersion: 1 } } : {}) },
      { returnDocument: 'after', session },
    ).lean()) as ReviewLinkDoc | null;
    if (!row) {
      const latest = await ReviewLink.findOne({ workspaceId: input.workspaceId, _id: link._id }).lean();
      if (latest?.state === 'revoked')
        throw new AppError({ status: 409, code: 'REVIEW_LINK_REVOKED', messageId: 'GEN-01' });
      throw revisionConflict({ name: 'Someone', time: formatIstDateTime(latest?.updatedAt ?? new Date()) });
    }
    if (passwordChanged) {
      await ReviewerSession.updateMany(
        { workspaceId: input.workspaceId, reviewLinkId: link._id, endedAt: null },
        { $set: { endedAt: new Date(), endReason: 'password_changed' } },
        { session },
      );
    }
    await refreshReviewCoverage(input.workspaceId, input.projectId, session);
    await recordAudit(
      input.actor,
      {
        action: 'REVIEW_LINK_UPDATED',
        workspaceId: input.workspaceId,
        entityType: 'review_link',
        entityId: link._id,
        metadata: { projectId: input.projectId, changes, ...assetMoves(changes.assetIds) },
      },
      session,
    );
    return row;
  });
  const [view] = await toViews([updated]);
  return { link: view!, skipped };
}

/** Revoke at once (RL-08 → RL-09). A Revoked link can't come back. */
export async function revokeReviewLink(input: ManageInput): Promise<ReviewLinkView> {
  const link = await loadManageable(input);
  const revoked = await withTransaction(async (session) => {
    const row = (await ReviewLink.findOneAndUpdate(
      { workspaceId: input.workspaceId, _id: link._id, state: { $ne: 'revoked' } },
      { $set: { state: 'revoked', revokedAt: new Date(), revokedBy: input.userId } },
      { returnDocument: 'after', session },
    ).lean()) as ReviewLinkDoc | null;
    if (!row) throw new AppError({ status: 409, code: 'REVIEW_LINK_REVOKED', messageId: 'GEN-01' });
    await ReviewerSession.updateMany(
      { workspaceId: input.workspaceId, reviewLinkId: link._id, endedAt: null },
      { $set: { endedAt: new Date(), endReason: 'link_revoked' } },
      { session },
    );
    await refreshReviewCoverage(input.workspaceId, input.projectId, session);
    await recordAudit(
      input.actor,
      {
        action: 'REVIEW_LINK_REVOKED',
        workspaceId: input.workspaceId,
        entityType: 'review_link',
        entityId: link._id,
        metadata: {
          projectId: input.projectId,
          name: link.name ?? '',
          targetType: link.targetType,
          assetIds: link.targetType === 'assets' ? (link.assetIds ?? []) : [],
        },
      },
      session,
    );
    return row;
  });
  const [view] = await toViews([revoked]);
  return view!;
}
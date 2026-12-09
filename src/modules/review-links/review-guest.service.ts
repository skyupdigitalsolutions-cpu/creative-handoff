// File: src/modules/review-links/review-guest.service.ts

import { verify as argonVerify } from '@node-rs/argon2';
import { RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';

import { cfg } from '../../config/cfg.service.js';
import { AppError } from '../../errors/app-error.js';
import { hashSecret, hashesEqual } from '../../lib/crypto.js';
import { logger } from '../../lib/logger.js';
import { getRedis } from '../../lib/redis.js';
import { presignGetObject } from '../../lib/storage/index.js';
import { DEFAULT_BRAND_COLOUR } from '../../shared/schemas/workspaces.js';
import { formatIstDate } from '../../utils/dates.js';
import { humanizeWait } from '../../utils/duration.js';
import { newToken } from '../../utils/id.js';
import {
  findReviewFile,
  getReviewAsset,
  listReviewAssets,
  type ReviewAssetCard,
  type ReviewAssetDetail,
} from '../assets/review-access.service.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { findProjectBrief } from '../projects/project.service.js';
import { findWorkspaceForReview, type WorkspaceForReview } from '../workspaces/workspace.service.js';

import { LinkView } from './link-view.model.js';
import { effectiveLinkState } from './review-link-state.service.js';
import { ReviewLink, type ReviewLinkDoc } from './review-link.model.js';
import { hashLinkToken, notice } from './review-link.service.js';
import { ReviewerSession, type ReviewerSessionDoc } from './reviewer-session.model.js';

/**
 * Guest review page (P-33). Every call runs the same checks in the same order (BR-33.1):
 * token → not Revoked → workspace Active → project Active / link not Paused → not expired.
 * Every "not available" reason gives the same RV-03 (BR-33.2).
 *
 * Two cookies, both HttpOnly, SameSite=Lax and limited to this link's API path (BR-33.3):
 * the password pass (signed, tied to the link's passwordVersion) and the reviewer session
 * (random; only its hash is stored).
 */

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const PASS_COOKIE = 'chh_rlp';
export const REVIEWER_COOKIE = 'chh_rvs';

const unavailable = () => new AppError({ status: 404, code: 'REVIEW_LINK_UNAVAILABLE', messageId: 'RV-03' });

export interface GuestContext {
  token: string;
  link: ReviewLinkDoc;
  workspace: WorkspaceForReview;
  project: { id: string; name: string };
  passwordOk: boolean;
  reviewer: ReviewerSessionDoc | null;
}

export interface GuestCookies {
  pass?: string | undefined;
  reviewer?: string | undefined;
}

const passMac = (link: ReviewLinkDoc, nonce: string) =>
  hashSecret('link-pass', `${link._id}:${link.passwordVersion ?? 0}:${nonce}`);

function passOk(link: ReviewLinkDoc, cookie: string | undefined): boolean {
  if (!link.passwordHash) return true;
  if (!cookie) return false;
  const [nonce, mac] = cookie.split('.');
  if (!nonce || !mac || !/^[0-9a-f]{64}$/.test(mac)) return false;
  return hashesEqual(mac, passMac(link, nonce));
}

/** Step 1 checks, then which gate (password, identity) this browser has passed. */
export async function resolveGuest(token: string, cookies: GuestCookies): Promise<GuestContext> {
  if (!TOKEN_PATTERN.test(token)) throw unavailable();
  const link = (await ReviewLink.findOne({ tokenHash: hashLinkToken(token) })
    .setOptions({ skipTenantCheck: true })
    .lean()) as ReviewLinkDoc | null;
  if (!link || link.state === 'revoked') throw unavailable();
  const workspace = await findWorkspaceForReview(link.workspaceId);
  if (!workspace || workspace.state !== 'active') throw unavailable();
  const project = await findProjectBrief(link.workspaceId, link.projectId);
  if (!project || project.state !== 'active' || link.state === 'paused') throw unavailable();
  if (effectiveLinkState(link) === 'expired') {
    throw new AppError({
      status: 410,
      code: 'REVIEW_LINK_EXPIRED',
      messageId: 'RV-02',
      params: { date: formatIstDate(link.expiresAt), workspace: workspace.name },
    });
  }

  const passwordOk = passOk(link, cookies.pass);
  let reviewer: ReviewerSessionDoc | null = null;
  if (passwordOk && cookies.reviewer && cookies.reviewer.length <= 100) {
    reviewer = await ReviewerSession.findOne({
      workspaceId: link.workspaceId,
      reviewLinkId: link._id,
      cookieTokenHash: hashSecret('reviewer-session', cookies.reviewer),
      endedAt: null,
      passwordVersion: link.passwordVersion ?? 0,
    }).lean();
  }
  return { token, link, workspace, project: { id: project.id, name: project.name }, passwordOk, reviewer };
}

/** Gate for asset pages: password first (RV-01), then identity (RV-06). */
export function requireReviewer(ctx: GuestContext): ReviewerSessionDoc {
  if (!ctx.passwordOk)
    throw new AppError({ status: 401, code: 'REVIEW_PASSWORD_REQUIRED', messageId: 'RV-01' });
  if (!ctx.reviewer) throw new AppError({ status: 401, code: 'REVIEWER_REQUIRED', messageId: 'RV-06' });
  return ctx.reviewer;
}

// ---------------------------------------------------------------------------------------------
// Review home: what the page shows before and after the gates
// ---------------------------------------------------------------------------------------------

export interface GuestPage {
  link: {
    name: string;
    projectName: string;
    workspaceName: string;
    expiresAt: Date;
    allowDownload: boolean;
    showDetails: boolean;
  };
  /** Logo and colour only when the link uses branding and the plan includes it (step 4). */
  branding: { logoUrl: string | null; brandColour: string } | null;
  /** What the browser must do next. */
  gate: 'password' | 'identity' | 'ready';
  notice: ReturnType<typeof notice> | null;
  reviewer: GuestReviewer | null;
}

export interface GuestReviewer {
  name: string;
  email: string;
  switchLabel: string;
  /** P-35: email confirmed on this link, until CFG-51 after confirming. */
  verified: boolean;
  verifiedUntil: Date | null;
  /** DC-01 while not verified: shown when the reviewer chooses Approve or Request changes. */
  verification: ReturnType<typeof notice> | null;
}

/** What the page shows about the reviewer in this browser (P-33 step 3, P-35). */
export function reviewerView(reviewer: {
  name: string;
  email: string;
  verifiedUntil?: Date | null;
}): GuestReviewer {
  const verified = Boolean(reviewer.verifiedUntil && reviewer.verifiedUntil > new Date());
  return {
    name: reviewer.name,
    email: reviewer.email,
    switchLabel: notice('RV-07', { name: reviewer.name }).message,
    verified,
    verifiedUntil: verified ? (reviewer.verifiedUntil ?? null) : null,
    verification: verified ? null : notice('DC-01', { n: cfg.get('CFG-01'), email: reviewer.email }),
  };
}

export async function getGuestPage(ctx: GuestContext): Promise<GuestPage> {
  const plan = cfg.get('CFG-60')[ctx.workspace.planCode];
  const branded = ctx.link.useBranding && plan.branding;
  const gate = !ctx.passwordOk ? 'password' : !ctx.reviewer ? 'identity' : 'ready';
  return {
    link: {
      name: ctx.link.name ?? '',
      projectName: ctx.project.name,
      workspaceName: ctx.workspace.name,
      expiresAt: ctx.link.expiresAt,
      allowDownload: ctx.link.allowDownload,
      showDetails: ctx.link.showDetails,
    },
    branding: branded
      ? {
          logoUrl: ctx.workspace.logoKey
            ? await presignGetObject(ctx.workspace.logoKey, cfg.get('CFG-31').downloadSec)
            : null,
          brandColour: ctx.workspace.brandColour ?? DEFAULT_BRAND_COLOUR,
        }
      : null,
    gate,
    notice: gate === 'password' ? notice('RV-01') : gate === 'identity' ? notice('RV-06') : null,
    reviewer: ctx.reviewer ? reviewerView(ctx.reviewer) : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Step 2: password (RV-04, RV-05 after CFG-49 wrong attempts per IP per link)
// ---------------------------------------------------------------------------------------------

let limiter: RateLimiterRedis | undefined;
let limiterSignature = '';
function passwordLimiter(): RateLimiterRedis {
  const { max, windowSec } = cfg.get('CFG-49');
  const signature = `${max}:${windowSec}`;
  if (!limiter || signature !== limiterSignature) {
    limiter = new RateLimiterRedis({
      storeClient: getRedis(),
      keyPrefix: 'rl:link-password',
      points: max,
      duration: windowSec,
    });
    limiterSignature = signature;
  }
  return limiter;
}

const lockedOut = (msBeforeNext: number) => {
  const seconds = Math.max(1, Math.ceil(msBeforeNext / 1000));
  return new AppError({
    status: 429,
    code: 'TOO_MANY_PASSWORD_ATTEMPTS',
    messageId: 'RV-05',
    params: { wait: humanizeWait(seconds), retryAfterSec: seconds },
  });
};

/** Returns the signed pass for the password cookie. */
export async function enterLinkPassword(ctx: GuestContext, password: string, ip: string): Promise<string> {
  if (!ctx.link.passwordHash) return createPass(ctx.link);
  const key = `${ctx.link._id}:${ip}`;
  const state = await passwordLimiter().get(key);
  if (state && state.remainingPoints <= 0) throw lockedOut(state.msBeforeNext);

  let ok = false;
  try {
    ok = await argonVerify(ctx.link.passwordHash, password);
  } catch (error) {
    logger.warn({ err: error, linkId: ctx.link._id }, 'Link password check failed');
  }
  if (ok) return createPass(ctx.link);

  try {
    const after = await passwordLimiter().consume(key);
    if (after.remainingPoints <= 0) throw lockedOut(after.msBeforeNext);
  } catch (rejection) {
    if (rejection instanceof AppError) throw rejection;
    if (rejection instanceof RateLimiterRes) throw lockedOut(rejection.msBeforeNext);
    throw rejection;
  }
  throw new AppError({ status: 401, code: 'WRONG_LINK_PASSWORD', messageId: 'RV-04', field: 'password' });
}

function createPass(link: ReviewLinkDoc): string {
  const nonce = newToken(12);
  return `${nonce}.${passMac(link, nonce)}`;
}

// ---------------------------------------------------------------------------------------------
// Step 3: identity, and "Switch reviewer" (step 8)
// ---------------------------------------------------------------------------------------------

export async function joinAsReviewer(
  ctx: GuestContext,
  input: { name: string; email: string },
  actor: AuditActor,
): Promise<{ cookie: string; reviewer: { name: string; email: string } }> {
  if (!ctx.passwordOk)
    throw new AppError({ status: 401, code: 'REVIEW_PASSWORD_REQUIRED', messageId: 'RV-01' });
  // A browser that switches identity ends its previous session first.
  if (ctx.reviewer) {
    await ReviewerSession.updateOne(
      { workspaceId: ctx.link.workspaceId, _id: ctx.reviewer._id, endedAt: null },
      { $set: { endedAt: new Date(), endReason: 'switched' } },
    );
  }
  const cookie = newToken(32);
  const now = new Date();
  const session = await ReviewerSession.create({
    workspaceId: ctx.link.workspaceId,
    reviewLinkId: ctx.link._id,
    name: input.name,
    email: input.email,
    cookieTokenHash: hashSecret('reviewer-session', cookie),
    passwordVersion: ctx.link.passwordVersion ?? 0,
    firstSeenAt: now,
    lastSeenAt: now,
    ip: actor.ipAddress,
    userAgent: actor.userAgent,
  });
  await recordAudit(actor, {
    action: 'REVIEWER_JOINED',
    workspaceId: ctx.link.workspaceId,
    entityType: 'reviewer_session',
    entityId: session._id,
    metadata: { reviewLinkId: ctx.link._id, name: input.name, email: input.email },
  });
  return { cookie, reviewer: { name: input.name, email: input.email } };
}

export async function switchReviewer(ctx: GuestContext): Promise<void> {
  if (!ctx.reviewer) return;
  await ReviewerSession.updateOne(
    { workspaceId: ctx.link.workspaceId, _id: ctx.reviewer._id, endedAt: null },
    { $set: { endedAt: new Date(), endReason: 'switched' } },
  );
}

// ---------------------------------------------------------------------------------------------
// Steps 4–7: assets, viewer, view records, downloads
// ---------------------------------------------------------------------------------------------

const targetOf = (link: ReviewLinkDoc): 'all' | string[] =>
  link.targetType === 'project' ? 'all' : (link.assetIds ?? []);

const downloadsLeft = (link: ReviewLinkDoc) =>
  link.allowDownload &&
  (link.downloadLimit === null ||
    link.downloadLimit === undefined ||
    link.downloadCount < link.downloadLimit);

export async function listGuestAssets(
  ctx: GuestContext,
): Promise<{ items: ReviewAssetCard[]; notice: ReturnType<typeof notice> | null }> {
  const reviewer = requireReviewer(ctx);
  await touch(ctx, reviewer);
  const items = await listReviewAssets(ctx.link.workspaceId, ctx.link.projectId, targetOf(ctx.link));
  return { items, notice: items.length === 0 ? notice('RV-14') : null };
}

async function touch(ctx: GuestContext, reviewer: ReviewerSessionDoc): Promise<void> {
  await ReviewerSession.updateOne(
    { workspaceId: ctx.link.workspaceId, _id: reviewer._id },
    { $set: { lastSeenAt: new Date() } },
  );
}

const istDay = (date: Date) => new Date(date.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/** Step 7: one view record per reviewer per asset per day; the link counts new ones. */
async function recordView(
  ctx: GuestContext,
  reviewer: ReviewerSessionDoc,
  assetId: string,
  versionId: string,
  actor: AuditActor,
) {
  const now = new Date();
  try {
    await LinkView.create({
      workspaceId: ctx.link.workspaceId,
      reviewLinkId: ctx.link._id,
      reviewerSessionId: reviewer._id,
      assetId,
      versionId,
      day: istDay(now),
    });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      await ReviewLink.updateOne(
        { workspaceId: ctx.link.workspaceId, _id: ctx.link._id },
        { $set: { lastOpenedAt: now } },
        { timestamps: false },
      );
      return;
    }
    throw error;
  }
  await ReviewLink.updateOne(
    { workspaceId: ctx.link.workspaceId, _id: ctx.link._id },
    { $inc: { viewCount: 1 }, $set: { lastOpenedAt: now } },
    { timestamps: false },
  );
  await recordAudit(actor, {
    action: 'LINK_VIEWED',
    workspaceId: ctx.link.workspaceId,
    entityType: 'review_link',
    entityId: ctx.link._id,
    metadata: { assetId, versionId, reviewerSessionId: reviewer._id },
  });
}

export interface GuestAssetView extends Omit<ReviewAssetDetail, 'details'> {
  canDownload: boolean;
  showDetails: boolean;
  /** Campaign details, only when the link shows them (P-31 "Show campaign details"). */
  details: ReviewAssetDetail['details'] | null;
  notices: ReturnType<typeof notice>[];
}

const removedFromLink = () => new AppError({ status: 404, code: 'ASSET_NOT_IN_REVIEW', messageId: 'RV-08' });

export async function getGuestAsset(
  ctx: GuestContext,
  assetId: string,
  versionId: string | undefined,
  actor: AuditActor,
): Promise<GuestAssetView> {
  const reviewer = requireReviewer(ctx);
  const showOlder = cfg.getForWorkspace('CFG-52', ctx.workspace.settings);
  const detail = await getReviewAsset({
    workspaceId: ctx.link.workspaceId,
    projectId: ctx.link.projectId,
    assetId,
    target: targetOf(ctx.link),
    versionId: versionId ?? null,
    showOlderVersions: showOlder,
  });
  // BR-33.1: never anything outside the link.
  if (!detail) throw removedFromLink();
  await touch(ctx, reviewer);
  await recordView(ctx, reviewer, assetId, detail.version.id, actor);

  const notices: ReturnType<typeof notice>[] = [];
  if (!detail.version.isCurrent) notices.push(notice('RV-13', { n: detail.version.number }));
  if (ctx.link.allowDownload && !downloadsLeft(ctx.link)) notices.push(notice('RV-12'));
  return {
    ...detail,
    canDownload: downloadsLeft(ctx.link),
    showDetails: ctx.link.showDetails,
    details: ctx.link.showDetails ? detail.details : null,
    notices,
  };
}

/** Download (step 5): only when the link allows it; each address issued counts (RV-12). */
export async function createGuestDownload(
  ctx: GuestContext,
  assetId: string,
  versionId: string,
  actor: AuditActor,
): Promise<{ url: string; fileName: string; sizeBytes: number; expiresAt: Date }> {
  const reviewer = requireReviewer(ctx);
  if (!ctx.link.allowDownload) {
    throw new AppError({ status: 403, code: 'DOWNLOADS_NOT_ALLOWED', messageId: 'GEN-03' });
  }
  const detail = await getReviewAsset({
    workspaceId: ctx.link.workspaceId,
    projectId: ctx.link.projectId,
    assetId,
    target: targetOf(ctx.link),
    versionId,
    showOlderVersions: cfg.getForWorkspace('CFG-52', ctx.workspace.settings),
  });
  if (!detail) throw removedFromLink();
  const file = await findReviewFile(ctx.link.workspaceId, assetId, versionId);
  if (!file) throw removedFromLink();

  const counted = await ReviewLink.updateOne(
    {
      workspaceId: ctx.link.workspaceId,
      _id: ctx.link._id,
      state: 'active',
      $or: [{ downloadLimit: null }, { $expr: { $lt: ['$downloadCount', '$downloadLimit'] } }],
    },
    { $inc: { downloadCount: 1 } },
    { timestamps: false },
  );
  if (counted.modifiedCount !== 1) {
    throw new AppError({ status: 429, code: 'LINK_DOWNLOAD_LIMIT', messageId: 'RV-12' });
  }
  const ttl = cfg.get('CFG-31').downloadSec;
  const url = await presignGetObject(file.storageKey, ttl, { downloadName: file.fileName });
  await recordAudit(actor, {
    action: 'LINK_DOWNLOADED',
    workspaceId: ctx.link.workspaceId,
    entityType: 'review_link',
    entityId: ctx.link._id,
    metadata: {
      assetId,
      versionId,
      version: file.number,
      reviewerSessionId: reviewer._id,
      reviewer: reviewer.email,
    },
  });
  return {
    url,
    fileName: file.fileName,
    sizeBytes: file.sizeBytes,
    expiresAt: new Date(Date.now() + ttl * 1000),
  };
}
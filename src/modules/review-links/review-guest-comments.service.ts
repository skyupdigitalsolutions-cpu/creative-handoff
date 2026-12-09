// File: src/modules/review-links/review-guest-comments.service.ts

import { cfg } from '../../config/cfg.service.js';
import { AppError } from '../../errors/app-error.js';
import { notFound } from '../../errors/http-errors.js';
import { formatMessage, type MessageId, type MessageParams } from '../../shared/messages/index.js';
import { findReviewVersion } from '../assets/review-access.service.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { requestCode, verifyCode } from '../auth/otp.service.js';
import {
  addComment,
  deleteComment,
  editComment,
  findCommentPlace,
  listComments,
  type CommentPanel,
  type CommentView,
  type NewComment,
} from '../comments/comment.service.js';

import { requireReviewer, type GuestContext } from './review-guest.service.js';
import { ReviewerSession, type ReviewerSessionDoc } from './reviewer-session.model.js';

/**
 * Guest comments (P-34, P-40) and email checks (P-35) on a review link. Every call first
 * passes the link checks (resolveGuest) and the reviewer gate; the asset and version must be
 * shown on this link (BR-34.2). The author is always the reviewer session (BR-34.1).
 */

const notice = (messageId: MessageId, params: MessageParams = {}) => ({
  messageId,
  message: formatMessage(messageId, params),
  params,
});

const targetOf = (ctx: GuestContext): 'all' | string[] =>
  ctx.link.targetType === 'project' ? 'all' : (ctx.link.assetIds ?? []);

const showOlder = (ctx: GuestContext) => cfg.getForWorkspace('CFG-52', ctx.workspace.settings);

const notOnLink = () => new AppError({ status: 404, code: 'ASSET_NOT_IN_REVIEW', messageId: 'RV-08' });

/** The version on this link, or RV-08 (never anything outside the link, BR-33.1). */
async function versionOnLink(ctx: GuestContext, assetId: string, versionId: string | null) {
  const found = await findReviewVersion({
    workspaceId: ctx.link.workspaceId,
    projectId: ctx.link.projectId,
    assetId,
    target: targetOf(ctx),
    versionId,
    showOlderVersions: showOlder(ctx),
  });
  if (!found) throw notOnLink();
  return found;
}

/** P-35: verified while verifiedUntil is in the future (CFG-51), on this link only (BR-35.2). */
export const isVerified = (reviewer: ReviewerSessionDoc, now = new Date()) =>
  Boolean(reviewer.verifiedUntil && reviewer.verifiedUntil > now);

// ---------------------------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------------------------

export async function listGuestComments(
  ctx: GuestContext,
  assetId: string,
  versionId: string | undefined,
  showResolved: boolean | undefined,
): Promise<CommentPanel> {
  const reviewer = requireReviewer(ctx);
  const version = await versionOnLink(ctx, assetId, versionId ?? null);
  return listComments({
    workspaceId: ctx.link.workspaceId,
    assetId,
    versionId: version.versionId,
    showResolved,
    viewer: { type: 'guest', reviewerSessionId: reviewer._id, showOlderVersions: showOlder(ctx) },
    checkProject: false,
  });
}

export async function addGuestComment(
  ctx: GuestContext,
  assetId: string,
  comment: Omit<NewComment, 'visibility'>,
  actor: AuditActor,
): Promise<CommentView> {
  const reviewer = requireReviewer(ctx);
  // A comment on an older version is allowed and stays on that version (P-34 failure table).
  await versionOnLink(ctx, assetId, comment.versionId);
  return addComment({
    workspaceId: ctx.link.workspaceId,
    assetId,
    author: {
      type: 'guest',
      reviewerSessionId: reviewer._id,
      reviewLinkId: ctx.link._id,
      name: reviewer.name,
      email: reviewer.email,
      verified: isVerified(reviewer),
    },
    comment: { ...comment, visibility: 'client' },
    actor,
  });
}

/** The comment's asset and version must still be on the link. */
async function ownCommentOnLink(ctx: GuestContext, commentId: string): Promise<ReviewerSessionDoc> {
  const reviewer = requireReviewer(ctx);
  const place = await findCommentPlace(ctx.link.workspaceId, commentId);
  if (!place) throw notFound('COMMENT_NOT_FOUND');
  await versionOnLink(ctx, place.assetId, place.versionId);
  return reviewer;
}

export async function editGuestComment(
  ctx: GuestContext,
  commentId: string,
  input: { rev: number; text: string },
  actor: AuditActor,
) {
  const reviewer = await ownCommentOnLink(ctx, commentId);
  return editComment({
    workspaceId: ctx.link.workspaceId,
    commentId,
    rev: input.rev,
    text: input.text,
    editor: { type: 'guest', reviewerSessionId: reviewer._id },
    actor,
  });
}

export async function deleteGuestComment(
  ctx: GuestContext,
  commentId: string,
  rev: number,
  actor: AuditActor,
) {
  const reviewer = await ownCommentOnLink(ctx, commentId);
  return deleteComment({
    workspaceId: ctx.link.workspaceId,
    commentId,
    rev,
    editor: { type: 'guest', reviewerSessionId: reviewer._id },
    actor,
  });
}

/** AC-39.3: guests see status labels but can never change them. */
export function refuseGuestStatusChange(ctx: GuestContext): never {
  requireReviewer(ctx);
  throw new AppError({ status: 403, code: 'GUEST_CANNOT_CHANGE_STATUS', messageId: 'GEN-03' });
}

// ---------------------------------------------------------------------------------------------
// P-35 Verify the reviewer's email
// ---------------------------------------------------------------------------------------------

export interface VerificationState {
  verified: boolean;
  verifiedUntil: Date | null;
  notice: ReturnType<typeof notice> | null;
  resendAfterSec?: number;
}

/** Step 2: a CFG-01-digit code to the reviewer's email, with the same limits as sign-in. */
export async function sendReviewerCode(ctx: GuestContext, ip: string): Promise<VerificationState> {
  const reviewer = requireReviewer(ctx);
  if (isVerified(reviewer))
    return { verified: true, verifiedUntil: reviewer.verifiedUntil ?? null, notice: null };
  const sent = await requestCode({
    email: reviewer.email.toLowerCase(),
    purpose: 'reviewer_verify',
    ip,
    emailKind: 'reviewer_verify',
    shareLinkId: ctx.link._id,
  });
  return {
    verified: false,
    verifiedUntil: null,
    notice: notice('DC-02', { email: sent.email, minutes: sent.expiresInMinutes }),
    resendAfterSec: sent.resendAfterSec,
  };
}

/** Step 4: checked as at sign-in (P-01 step 7); verified for CFG-51 on this link. */
export async function verifyReviewer(
  ctx: GuestContext,
  code: string,
  actor: AuditActor,
): Promise<VerificationState> {
  const reviewer = requireReviewer(ctx);
  if (isVerified(reviewer))
    return { verified: true, verifiedUntil: reviewer.verifiedUntil ?? null, notice: null };
  const outcome = await verifyCode({
    email: reviewer.email.toLowerCase(),
    purpose: 'reviewer_verify',
    code,
    shareLinkId: ctx.link._id,
  });
  if (!outcome.ok) throw outcome.error;

  const verifiedUntil = new Date(Date.now() + cfg.get('CFG-51') * 1000);
  const updated = await ReviewerSession.updateOne(
    { workspaceId: ctx.link.workspaceId, _id: reviewer._id, endedAt: null },
    { $set: { verifiedUntil } },
  );
  // The session ended meanwhile (Switch reviewer, new password): the code can't count for it.
  if (updated.modifiedCount !== 1)
    throw new AppError({ status: 401, code: 'REVIEWER_REQUIRED', messageId: 'RV-06' });
  await recordAudit(
    { ...actor, actorId: reviewer._id },
    {
      action: 'REVIEWER_VERIFIED',
      workspaceId: ctx.link.workspaceId,
      entityType: 'reviewer_session',
      entityId: reviewer._id,
      metadata: { reviewLinkId: ctx.link._id, email: reviewer.email, verifiedUntil },
    },
  );
  return { verified: true, verifiedUntil, notice: null };
}
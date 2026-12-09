// File: src/modules/review-links/review-links.controller.ts

import type { CookieOptions, Request, RequestHandler, Response } from 'express';

import { env, isProduction } from '../../config/env.js';
import { notFound } from '../../errors/http-errors.js';
import { clientIp } from '../../middleware/rate-limit.js';
import { validated } from '../../middleware/validate.js';
import {
  CreateReviewLinkBody,
  GuestAssetParams,
  GuestAssetQuery,
  GuestParams,
  GuestVersionParams,
  LinkPasswordBody,
  ProjectLinksParams,
  ReviewerIdentityBody,
  ReviewLinkParams,
  UpdateReviewLinkBody,
} from '../../shared/schemas/review-links.js';
import {
  CommentsQuery,
  DeleteCommentBody,
  EditCommentBody,
  GuestAddCommentBody,
  GuestCommentParams,
  ReviewerCodeBody,
} from '../../shared/schemas/comments.js';
import { actorFromRequest } from '../audit/audit.service.js';

import {
  createGuestDownload,
  enterLinkPassword,
  getGuestAsset,
  getGuestPage,
  joinAsReviewer,
  listGuestAssets,
  PASS_COOKIE,
  resolveGuest,
  REVIEWER_COOKIE,
  reviewerView,
  switchReviewer,
  type GuestContext,
} from './review-guest.service.js';
import {
  addGuestComment,
  deleteGuestComment,
  editGuestComment,
  listGuestComments,
  refuseGuestStatusChange,
  sendReviewerCode,
  verifyReviewer,
} from './review-guest-comments.service.js';
import {
  createReviewLink,
  getReviewLink,
  getReviewLinkUrl,
  listReviewLinks,
  notice,
  revokeReviewLink,
  updateReviewLink,
} from './review-link.service.js';

function ctx(req: Request) {
  if (!req.workspace || !req.auth || !req.membership) throw notFound('WORKSPACE_NOT_FOUND');
  return {
    workspaceId: req.workspace.id,
    userId: req.auth.userId,
    scope: req.permissionScope ?? 'own',
    actor: actorFromRequest(req),
  };
}

// ---------- Team side (P-31, P-32) ----------

/** GET /w/:slug/projects/:projectId/review-links */
export const listLinksHandler = validated({ params: ProjectLinksParams }, async ({ params }, req, res) => {
  res.json({ items: await listReviewLinks(ctx(req).workspaceId, params.projectId) });
});

/** POST /w/:slug/projects/:projectId/review-links — RL-05 (+ RL-02, RL-13). */
export const createLinkHandler = validated(
  { params: ProjectLinksParams, body: CreateReviewLinkBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const result = await createReviewLink({
      ...body,
      workspaceId: c.workspaceId,
      projectId: params.projectId,
      userId: c.userId,
      actor: c.actor,
    });
    res.status(201).json(result);
  },
);

/** GET …/review-links/:linkId */
export const getLinkHandler = validated({ params: ReviewLinkParams }, async ({ params }, req, res) => {
  res.json({ link: await getReviewLink(ctx(req).workspaceId, params.projectId, params.linkId) });
});

/** GET …/review-links/:linkId/url — copy the link again (RL-06 is shown by the browser). */
export const linkUrlHandler = validated({ params: ReviewLinkParams }, async ({ params }, req, res) => {
  res.json({
    url: await getReviewLinkUrl(ctx(req).workspaceId, params.projectId, params.linkId),
    ...notice('RL-06'),
  });
});

/** PATCH …/review-links/:linkId — GEN-11 (with RL-02 when added assets weren't ready). */
export const updateLinkHandler = validated(
  { params: ReviewLinkParams, body: UpdateReviewLinkBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const result = await updateReviewLink({
      ...c,
      ...body,
      projectId: params.projectId,
      linkId: params.linkId,
    });
    res.json({
      link: result.link,
      skipped: result.skipped,
      notices: [
        notice('GEN-11'),
        ...(result.skipped.length
          ? [
              notice('RL-02', {
                n: result.skipped.length,
                names: result.skipped.map((a) => a.name).join(', '),
              }),
            ]
          : []),
      ],
    });
  },
);

/** POST …/review-links/:linkId/revoke — RL-09 (the browser shows RL-08 first). */
export const revokeLinkHandler = validated({ params: ReviewLinkParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  const link = await revokeReviewLink({ ...c, projectId: params.projectId, linkId: params.linkId });
  res.json({ link, ...notice('RL-09') });
});

// ---------- Guest side (P-33) ----------

/** BR-33.3: HttpOnly, Secure, SameSite=Lax, limited to this link's API path. */
function cookieOptions(token: string, expiresAt: Date): CookieOptions {
  const domain = env.COOKIE_DOMAIN && env.COOKIE_DOMAIN !== 'localhost' ? env.COOKIE_DOMAIN : undefined;
  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path: `/api/v1/review/${token}`,
    expires: expiresAt,
    ...(domain ? { domain } : {}),
  };
}

const readCookies = (req: Request) => {
  const cookies = (req.cookies ?? {}) as Record<string, string | undefined>;
  return { pass: cookies[PASS_COOKIE], reviewer: cookies[REVIEWER_COOKIE] };
};

const guest = async (req: Request, token: string): Promise<GuestContext> =>
  resolveGuest(token, readCookies(req));

function clearReviewer(res: Response, c: GuestContext) {
  res.clearCookie(REVIEWER_COOKIE, { ...cookieOptions(c.token, c.link.expiresAt), expires: undefined });
}

/** GET /review/:token — link details and which gate comes next (RV-01, RV-06). */
export const guestPageHandler = validated({ params: GuestParams }, async ({ params }, req, res) => {
  res.json(await getGuestPage(await guest(req, params.token)));
});

/** POST /review/:token/password — RV-04 / RV-05. */
export const guestPasswordHandler = validated(
  { params: GuestParams, body: LinkPasswordBody },
  async ({ params, body }, req, res) => {
    const c = await guest(req, params.token);
    const pass = await enterLinkPassword(c, body.password, clientIp(req));
    res.cookie(PASS_COOKIE, pass, cookieOptions(c.token, c.link.expiresAt));
    res.json(await getGuestPage({ ...c, passwordOk: true }));
  },
);

/** POST /review/:token/identity — name and email (FF-03, FF-01); audit REVIEWER_JOINED. */
export const guestIdentityHandler = validated(
  { params: GuestParams, body: ReviewerIdentityBody },
  async ({ params, body }, req, res) => {
    const c = await guest(req, params.token);
    const joined = await joinAsReviewer(c, body, actorFromRequest(req));
    res.cookie(REVIEWER_COOKIE, joined.cookie, cookieOptions(c.token, c.link.expiresAt));
    const page = await getGuestPage(c);
    res.status(201).json({
      ...page,
      gate: 'ready',
      notice: null,
      // A new identity is never verified (BR-35.1).
      reviewer: reviewerView({ ...joined.reviewer, verifiedUntil: null }),
    });
  },
);

/** POST /review/:token/switch — "Not {name}? Switch reviewer" (RV-07). */
export const guestSwitchHandler = validated({ params: GuestParams }, async ({ params }, req, res) => {
  const c = await guest(req, params.token);
  await switchReviewer(c);
  clearReviewer(res, c);
  res.json(await getGuestPage({ ...c, reviewer: null }));
});

/** GET /review/:token/assets — review home grid (RV-14 when nothing is ready). */
export const guestAssetsHandler = validated({ params: GuestParams }, async ({ params }, req, res) => {
  res.json(await listGuestAssets(await guest(req, params.token)));
});

/** GET /review/:token/assets/:assetId?versionId= — the viewer (RV-08, RV-12, RV-13). */
export const guestAssetHandler = validated(
  { params: GuestAssetParams, query: GuestAssetQuery },
  async ({ params, query }, req, res) => {
    const c = await guest(req, params.token);
    res.json(await getGuestAsset(c, params.assetId, query.versionId, actorFromRequest(req)));
  },
);

/** POST /review/:token/assets/:assetId/versions/:versionId/download — RV-12 at the limit. */
export const guestDownloadHandler = validated(
  { params: GuestVersionParams },
  async ({ params }, req, res) => {
    const c = await guest(req, params.token);
    res.json(await createGuestDownload(c, params.assetId, params.versionId, actorFromRequest(req)));
  },
);

// ---------- Guest comments (P-34, P-39, P-40) and email check (P-35) ----------

/** GET /review/:token/assets/:assetId/comments?versionId=&showResolved= — client-visible only. */
export const guestCommentsHandler = validated(
  { params: GuestAssetParams, query: CommentsQuery },
  async ({ params, query }, req, res) => {
    const c = await guest(req, params.token);
    res.json(await listGuestComments(c, params.assetId, query.versionId, query.showResolved));
  },
);

/** POST /review/:token/assets/:assetId/comments — P-34 (Idempotency-Key: a retry never posts twice). */
export const guestAddCommentHandler = validated(
  { params: GuestAssetParams, body: GuestAddCommentBody },
  async ({ params, body }, req, res) => {
    const c = await guest(req, params.token);
    res.status(201).json({ comment: await addGuestComment(c, params.assetId, body, actorFromRequest(req)) });
  },
);

/** PATCH /review/:token/comments/:commentId — the reviewer's own comment (P-40). */
export const guestEditCommentHandler = validated(
  { params: GuestCommentParams, body: EditCommentBody },
  async ({ params, body }, req, res) => {
    const c = await guest(req, params.token);
    res.json(await editGuestComment(c, params.commentId, body, actorFromRequest(req)));
  },
);

/** DELETE /review/:token/comments/:commentId — CM-09. */
export const guestDeleteCommentHandler = validated(
  { params: GuestCommentParams, body: DeleteCommentBody },
  async ({ params, body }, req, res) => {
    const c = await guest(req, params.token);
    res.json(await deleteGuestComment(c, params.commentId, body.rev, actorFromRequest(req)));
  },
);

/** PUT /review/:token/comments/:commentId/status — always GEN-03 (AC-39.3). */
export const guestCommentStatusHandler = validated(
  { params: GuestCommentParams },
  async ({ params }, req) => {
    refuseGuestStatusChange(await guest(req, params.token));
  },
);

/** POST /review/:token/verification/code — DC-02 (AU-05 / AU-06 / AU-07 as at sign-in). */
export const guestSendCodeHandler = validated({ params: GuestParams }, async ({ params }, req, res) => {
  const c = await guest(req, params.token);
  res.json(await sendReviewerCode(c, clientIp(req)));
});

/** POST /review/:token/verification — the code (FD-15 / AU-02 / AU-03 / AU-04). */
export const guestVerifyHandler = validated(
  { params: GuestParams, body: ReviewerCodeBody },
  async ({ params, body }, req, res) => {
    const c = await guest(req, params.token);
    res.json(await verifyReviewer(c, body.code, actorFromRequest(req)));
  },
);

/** Review pages must stay out of search engines (BR-31.4). */
export const noIndex: RequestHandler = (_req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
};
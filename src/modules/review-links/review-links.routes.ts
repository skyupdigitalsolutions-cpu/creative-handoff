// File: src/modules/review-links/review-links.routes.ts

import { Router } from 'express';

import { idempotency } from '../../middleware/idempotency.js';
import { requireAllowedOrigin } from '../../middleware/origin-check.js';
import { permit } from '../../middleware/permit.js';
import { guestRateLimit } from '../../middleware/rate-limit.js';
import { requireWithinPlan } from '../../middleware/require-within-plan.js';

import {
  createLinkHandler,
  getLinkHandler,
  guestAddCommentHandler,
  guestAssetHandler,
  guestCommentsHandler,
  guestCommentStatusHandler,
  guestDeleteCommentHandler,
  guestEditCommentHandler,
  guestSendCodeHandler,
  guestVerifyHandler,
  guestAssetsHandler,
  guestDownloadHandler,
  guestIdentityHandler,
  guestPageHandler,
  guestPasswordHandler,
  guestSwitchHandler,
  linkUrlHandler,
  listLinksHandler,
  noIndex,
  revokeLinkHandler,
  updateLinkHandler,
} from './review-links.controller.js';

/** /api/v1/w/:slug/projects/:projectId/review-links — P-31, P-32 (team side). */
export function createReviewLinkRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/', permit('assets:view'), listLinksHandler);
  // Not while the workspace is over a plan limit. A double click creates one link: the
  // workspace router already applies Idempotency-Key handling (G-08).
  router.post('/', permit('review-links:create'), requireWithinPlan(), createLinkHandler);
  router.get('/:linkId', permit('assets:view'), getLinkHandler);
  router.get('/:linkId/url', permit('assets:view'), linkUrlHandler);
  // Members: links they created (checked in the service).
  router.patch('/:linkId', permit('review-links:manage'), updateLinkHandler);
  router.post('/:linkId/revoke', permit('review-links:manage'), revokeLinkHandler);
  return router;
}

/**
 * /api/v1/review/:token — the guest review page (P-33). No account; the link token, the
 * password cookie and the reviewer cookie decide everything, re-checked on every call.
 * POSTs must come from the app's own origin (CSRF, like BR-03.3).
 */
export function createGuestReviewRouter(): Router {
  const router = Router();
  router.use(noIndex, guestRateLimit);
  router.get('/:token', guestPageHandler);
  router.post('/:token/password', requireAllowedOrigin, guestPasswordHandler);
  router.post('/:token/identity', requireAllowedOrigin, guestIdentityHandler);
  router.post('/:token/switch', requireAllowedOrigin, guestSwitchHandler);
  router.get('/:token/assets', guestAssetsHandler);
  router.get('/:token/assets/:assetId', guestAssetHandler);
  router.post(
    '/:token/assets/:assetId/versions/:versionId/download',
    requireAllowedOrigin,
    guestDownloadHandler,
  );
  // Comments (P-34, P-39, P-40): posting takes an Idempotency-Key so a retry never posts twice.
  router.get('/:token/assets/:assetId/comments', guestCommentsHandler);
  router.post('/:token/assets/:assetId/comments', requireAllowedOrigin, idempotency, guestAddCommentHandler);
  router.patch('/:token/comments/:commentId', requireAllowedOrigin, guestEditCommentHandler);
  router.delete('/:token/comments/:commentId', requireAllowedOrigin, guestDeleteCommentHandler);
  router.put('/:token/comments/:commentId/status', requireAllowedOrigin, guestCommentStatusHandler);
  // Email check before a decision (P-35).
  router.post('/:token/verification/code', requireAllowedOrigin, guestSendCodeHandler);
  router.post('/:token/verification', requireAllowedOrigin, guestVerifyHandler);
  return router;
}
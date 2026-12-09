// File: src/routes/workspace.routes.ts

import { Router } from 'express';

import { authenticate, requireCompleteProfile } from '../middleware/authenticate.js';
import { idempotency } from '../middleware/idempotency.js';
import { apiRateLimit } from '../middleware/rate-limit.js';
import { resolveTenant } from '../middleware/resolve-tenant.js';
import { enforceWorkspaceState } from '../middleware/workspace-state.js';
import { createAssetRoutes, createProjectAssetRoutes } from '../modules/assets/index.js';
import { createAssetCommentRoutes, createCommentRoutes } from '../modules/comments/index.js';
import { createHistoryRoutes } from '../modules/history/index.js';
import { createReviewLinkRoutes } from '../modules/review-links/index.js';
import { createUtmRulesRoutes } from '../modules/utm/index.js';
import {
  createInvitationsRoutes,
  createMembershipActionRoutes,
  createMembersRoutes,
} from '../modules/members/index.js';
import { createProjectRoutes, createTagRoutes, createTrashRoutes } from '../modules/projects/index.js';
import { createUploadRoutes } from '../modules/uploads/index.js';
import { createWorkspaceRoutes } from '../modules/workspaces/index.js';

/**
 * Everything under /api/v1/w/:slug runs this chain, in this order:
 *   authenticate → complete profile (name/terms done) → rate limit (per user) → idempotency →
 *   resolve workspace from membership →
 *   workspace state (suspended / pending deletion)
 * Each route then adds permit('<action>') and, for usage-adding actions, requireWithinPlan().
 *
 * Owner-only exceptions that must work while suspended (billing) or pending deletion
 * (restore) get their own router with relaxed enforceWorkspaceState options (Weeks 1 and 4).
 */
export function createTenantRouter(): Router {
  const router = Router({ mergeParams: true });
  router.use(
    authenticate,
    requireCompleteProfile,
    apiRateLimit,
    idempotency,
    resolveTenant,
    enforceWorkspaceState(),
  );

  router.use('/', createWorkspaceRoutes());
  router.use('/', createMembershipActionRoutes());
  router.use('/members', createMembersRoutes());
  router.use('/invitations', createInvitationsRoutes());
  // Before /projects so the library routes are reached first.
  router.use('/projects/:projectId/assets', createProjectAssetRoutes());
  router.use('/projects/:projectId/review-links', createReviewLinkRoutes());
  router.use('/projects', createProjectRoutes());
  router.use('/tags', createTagRoutes());
  router.use('/trash', createTrashRoutes());
  router.use('/uploads', createUploadRoutes());
  router.use('/assets/:assetId/history', createHistoryRoutes());
  router.use('/assets/:assetId/comments', createAssetCommentRoutes());
  router.use('/comments', createCommentRoutes());
  router.use('/assets', createAssetRoutes());
  router.use('/utm-rules', createUtmRulesRoutes());
  return router;
}
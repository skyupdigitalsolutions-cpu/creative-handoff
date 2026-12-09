// File: src/modules/comments/comments.routes.ts

import { Router } from 'express';

import { permit } from '../../middleware/permit.js';

import {
  addCommentHandler,
  commentStatusHandler,
  deleteCommentHandler,
  editCommentHandler,
  listCommentsHandler,
} from './comments.controller.js';

/** /api/v1/w/:slug/assets/:assetId/comments — the Comments panel and posting (P-34). */
export function createAssetCommentRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/', permit('assets:view'), listCommentsHandler);
  router.post('/', permit('comments:create'), addCommentHandler);
  return router;
}

/**
 * /api/v1/w/:slug/comments/:commentId — status (P-39) and the author's own edit or delete
 * (P-40; the service checks the author, the CFG-53 window and that it's still Open).
 */
export function createCommentRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.patch('/:commentId', permit('comments:edit-own'), editCommentHandler);
  router.delete('/:commentId', permit('comments:edit-own'), deleteCommentHandler);
  router.put('/:commentId/status', permit('comments:change-status'), commentStatusHandler);
  return router;
}
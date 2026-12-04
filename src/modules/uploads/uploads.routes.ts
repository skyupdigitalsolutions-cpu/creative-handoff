// File: src/modules/uploads/uploads.routes.ts

import { Router } from 'express';

import { permit } from '../../middleware/permit.js';
import { requireWithinPlan } from '../../middleware/require-within-plan.js';

import {
  cancelUploadHandler,
  completeUploadHandler,
  listOpenUploadsHandler,
  partUrlsHandler,
  startUploadHandler,
  uploadStatusHandler,
} from './uploads.controller.js';

/**
 * /api/v1/w/:slug/uploads — P-21. Starting needs the workspace within its plan (G-17);
 * finishing an upload that already reserved its storage does not.
 */
export function createUploadRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.post('/', permit('assets:upload'), requireWithinPlan(), startUploadHandler);
  router.get('/', permit('assets:upload'), listOpenUploadsHandler);
  router.get('/:sessionId', permit('assets:upload'), uploadStatusHandler);
  router.post('/:sessionId/part-urls', permit('assets:upload'), partUrlsHandler);
  router.post('/:sessionId/complete', permit('assets:upload'), completeUploadHandler);
  router.delete('/:sessionId', permit('assets:upload'), cancelUploadHandler);
  return router;
}

// File: src/modules/history/history.routes.ts

import { Router } from 'express';

import { permit } from '../../middleware/permit.js';

import { historyHandler } from './history.controller.js';

/**
 * /api/v1/w/:slug/assets/:assetId/history — P-42. Owner, Admin and Member; the service also
 * lets Owner and Admin read the history of assets in Trash. Reviewers never see it.
 */
export function createHistoryRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/', permit('assets:view'), historyHandler);
  return router;
}
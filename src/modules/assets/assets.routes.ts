// File: src/modules/assets/assets.routes.ts

import { Router } from 'express';

import { permit } from '../../middleware/permit.js';

import { retryPreviewHandler, retryScanHandler, versionStatusHandler } from './assets.controller.js';

/**
 * /api/v1/w/:slug/assets — Week 2 Day 3: version status (P-22) and retries (P-23).
 * Library, rename, move, tags and Trash arrive on Day 4.
 */
export function createAssetRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/:assetId/versions/:versionId', permit('assets:view'), versionStatusHandler);
  router.post(
    '/:assetId/versions/:versionId/retry-scan',
    permit('assets:retry-processing'),
    retryScanHandler,
  );
  router.post(
    '/:assetId/versions/:versionId/retry-preview',
    permit('assets:retry-processing'),
    retryPreviewHandler,
  );
  return router;
}
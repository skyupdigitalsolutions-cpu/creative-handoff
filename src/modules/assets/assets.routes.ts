// File: src/modules/assets/assets.routes.ts

import { Router } from 'express';

import { permit } from '../../middleware/permit.js';

import {
  assetDetailHandler,
  downloadHandler,
  listAssetsHandler,
  moveAssetsHandler,
  renameAssetHandler,
  restoreAssetHandler,
  retryPreviewHandler,
  retryScanHandler,
  tagAssetsHandler,
  trashAssetHandler,
  versionStatusHandler,
} from './assets.controller.js';

/**
 * /api/v1/w/:slug/assets — one asset: the Asset page and download (P-24), rename (P-27),
 * Trash and restore (P-28), processing status and retries (P-22, P-23).
 */
export function createAssetRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/:assetId', permit('assets:view'), assetDetailHandler);
  router.patch('/:assetId', permit('assets:edit'), renameAssetHandler);
  // Members: own uploads without client decisions; the service checks (P-28 "Who").
  router.delete('/:assetId', permit('assets:delete'), trashAssetHandler);
  router.post('/:assetId/restore', permit('assets:restore'), restoreAssetHandler);
  router.get('/:assetId/versions/:versionId', permit('assets:view'), versionStatusHandler);
  router.post('/:assetId/versions/:versionId/download', permit('assets:view'), downloadHandler);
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

/** /api/v1/w/:slug/projects/:projectId/assets — the project library (P-24) and bulk organise (P-27). */
export function createProjectAssetRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/', permit('assets:view'), listAssetsHandler);
  router.post('/move', permit('assets:edit'), moveAssetsHandler);
  router.post('/tags', permit('assets:edit'), tagAssetsHandler);
  return router;
}
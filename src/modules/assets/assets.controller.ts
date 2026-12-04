// File: src/modules/assets/assets.controller.ts

import type { Request, Response } from 'express';

import { notFound } from '../../errors/http-errors.js';
import { validated } from '../../middleware/validate.js';
import { formatMessage } from '../../shared/messages/index.js';
import { VersionParams } from '../../shared/schemas/assets.js';
import { actorFromRequest } from '../audit/audit.service.js';

import { getVersionView, retryPreview, retryScan, type VersionView } from './processing.service.js';

function ctx(req: Request) {
  if (!req.workspace || !req.auth || !req.membership) throw notFound('WORKSPACE_NOT_FOUND');
  return { workspaceId: req.workspace.id, userId: req.auth.userId, scope: req.permissionScope ?? 'own' };
}

/** GET /w/:slug/assets/:assetId/versions/:versionId — state, notice and preview addresses. */
export const versionStatusHandler = validated({ params: VersionParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  res.json({ version: await getVersionView(c.workspaceId, params.assetId, params.versionId) });
});

function sendRetryResult(res: Response, result: { view: VersionView; queued: boolean }) {
  if (!result.queued) {
    res.json({ version: result.view, notice: null });
    return;
  }
  const params = { fileName: result.view.fileName };
  res.status(202).json({
    version: result.view,
    notice: { messageId: 'PC-06', message: formatMessage('PC-06', params), params },
  });
}

/** POST …/retry-scan — P-23 after Scan failed. */
export const retryScanHandler = validated({ params: VersionParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  sendRetryResult(res, await retryScan({ ...c, ...params, actor: actorFromRequest(req) }));
});

/** POST …/retry-preview — P-23 after making the preview failed. */
export const retryPreviewHandler = validated({ params: VersionParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  sendRetryResult(res, await retryPreview({ ...c, ...params, actor: actorFromRequest(req) }));
});
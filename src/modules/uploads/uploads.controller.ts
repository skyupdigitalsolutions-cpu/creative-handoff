// File: src/modules/uploads/uploads.controller.ts

import type { Request, RequestHandler } from 'express';

import { notFound } from '../../errors/http-errors.js';
import { validated } from '../../middleware/validate.js';
import { formatMessage } from '../../shared/messages/index.js';
import { PartUrlsBody, StartUploadBody, UploadParams } from '../../shared/schemas/uploads.js';
import { actorFromRequest } from '../audit/audit.service.js';

import {
  cancelUpload,
  completeUpload,
  getUploadStatus,
  listOpenUploads,
  renewPartUrls,
  startUpload,
} from './upload.service.js';

function ctx(req: Request) {
  if (!req.workspace || !req.auth || !req.membership) throw notFound('WORKSPACE_NOT_FOUND');
  return {
    workspace: { id: req.workspace.id, planCode: req.workspace.planCode },
    userId: req.auth.userId,
    role: req.membership.role,
  };
}

/** POST /w/:slug/uploads — start a session; returns the part size and presigned part addresses. */
export const startUploadHandler = validated({ body: StartUploadBody }, async ({ body }, req, res) => {
  const c = ctx(req);
  const result = await startUpload({ workspace: c.workspace, userId: c.userId, ...body });
  res.status(201).json(result);
});

/** GET /w/:slug/uploads — my unfinished uploads, to offer resuming after a refresh (UP-08). */
export const listOpenUploadsHandler: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const sessions = await listOpenUploads(c.workspace.id, c.userId);
  res.json({
    sessions,
    notice:
      sessions.length > 0
        ? {
            messageId: 'UP-08',
            message: formatMessage('UP-08', { n: sessions.length }),
            params: { n: sessions.length },
          }
        : null,
  });
};

export const uploadStatusHandler = validated({ params: UploadParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  res.json(await getUploadStatus(c.workspace.id, params.sessionId, c.userId));
});

export const partUrlsHandler = validated(
  { params: UploadParams, body: PartUrlsBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    res.json(await renewPartUrls(c.workspace.id, params.sessionId, c.userId, body.partNumbers));
  },
);

export const completeUploadHandler = validated({ params: UploadParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  const result = await completeUpload({
    workspace: c.workspace,
    sessionId: params.sessionId,
    userId: c.userId,
    role: c.role,
    actor: actorFromRequest(req),
  });
  const toast = { n: result.version.number, asset: result.asset.name };
  res.json({
    ...result,
    // P-41 step 5: the VR-04 toast for a new version.
    notice: result.isNewVersion
      ? { messageId: 'VR-04', message: formatMessage('VR-04', toast), params: toast }
      : null,
    storageNotice: result.storageNotice
      ? {
          messageId: 'UP-14',
          message: formatMessage('UP-14', result.storageNotice),
          params: result.storageNotice,
        }
      : null,
  });
});

export const cancelUploadHandler = validated({ params: UploadParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  await cancelUpload(c.workspace.id, params.sessionId, c.userId);
  res.status(204).end();
});
// File: src/modules/history/history.controller.ts

import type { Request } from 'express';

import { env } from '../../config/env.js';
import { notFound } from '../../errors/http-errors.js';
import { validated } from '../../middleware/validate.js';
import { formatMessage } from '../../shared/messages/index.js';
import { AssetParams } from '../../shared/schemas/assets.js';
import { HistoryQuery } from '../../shared/schemas/history.js';

import { getAssetHistory } from './history.service.js';

function ctx(req: Request) {
  if (!req.workspace || !req.membership) throw notFound('WORKSPACE_NOT_FOUND');
  return { workspaceId: req.workspace.id, role: req.membership.role };
}

/** GET /w/:slug/assets/:assetId/history — the History tab (P-42). */
export const historyHandler = validated(
  { params: AssetParams, query: HistoryQuery },
  async ({ params, query }, req, res) => {
    const c = ctx(req);
    const { empty, partial, ...history } = await getAssetHistory({
      workspaceId: c.workspaceId,
      assetId: params.assetId,
      role: c.role,
      ...query,
    });
    const failed = { supportEmail: env.SUPPORT_EMAIL, requestId: req.requestId ?? 'unknown' };
    res.json({
      ...history,
      notice: empty ? { messageId: 'HI-01', message: formatMessage('HI-01') } : null,
      // BP-17: what could be read is shown; GEN-99 marks the part that failed.
      partialError: partial
        ? { messageId: 'GEN-99', message: formatMessage('GEN-99', failed), params: failed }
        : null,
    });
  },
);
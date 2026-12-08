// File: src/modules/assets/assets.controller.ts

import type { Request, Response } from 'express';

import { notFound } from '../../errors/http-errors.js';
import { validated } from '../../middleware/validate.js';
import { formatMessage, type MessageId, type MessageParams } from '../../shared/messages/index.js';
import {
  AssetParams,
  BulkEditBody,
  BulkRowsQuery,
  ListAssetsQuery,
  MoveAssetsBody,
  ProjectAssetsParams,
  RenameAssetBody,
  TagAssetsBody,
  UpdateDetailsBody,
  VersionParams,
} from '../../shared/schemas/assets.js';
import { SaveUtmBody, UtmBuilderQuery, UtmValuesBody } from '../../shared/schemas/utm.js';
import { actorFromRequest } from '../audit/audit.service.js';

import {
  getAssetDetails,
  getUtmBuilder,
  previewUtm,
  saveUtm,
  updateAssetDetails,
} from './asset-details.service.js';
import { restoreAsset, trashAsset, trashConfirmation } from './asset-trash.service.js';
import { bulkEdit, getBulkRows } from './bulk-edit.service.js';
import {
  createDownloadUrl,
  getAssetDetail,
  listAssets,
  moveAssets,
  renameAsset,
  tagAssets,
} from './library.service.js';
import { getVersionView, retryPreview, retryScan, type VersionView } from './processing.service.js';

function ctx(req: Request) {
  if (!req.workspace || !req.auth || !req.membership) throw notFound('WORKSPACE_NOT_FOUND');
  return {
    workspaceId: req.workspace.id,
    userId: req.auth.userId,
    scope: req.permissionScope ?? 'own',
    actor: actorFromRequest(req),
  };
}

const notice = (messageId: MessageId, params: MessageParams = {}) => ({
  messageId,
  message: formatMessage(messageId, params),
  params,
});

// ---------- P-24 library ----------

/** GET /w/:slug/projects/:projectId/assets — grid / list with search, filters, sort, paging. */
export const listAssetsHandler = validated(
  { params: ProjectAssetsParams, query: ListAssetsQuery },
  async ({ params, query }, req, res) => {
    const page = await listAssets({
      workspaceId: ctx(req).workspaceId,
      projectId: params.projectId,
      ...query,
    });
    res.json({ ...page, notice: page.empty ? notice(page.empty) : null });
  },
);

/** GET /w/:slug/assets/:assetId — the Asset page: card, versions, and the version shown first. */
export const assetDetailHandler = validated({ params: AssetParams }, async ({ params }, req, res) => {
  const detail = await getAssetDetail(ctx(req).workspaceId, params.assetId);
  res.json({
    ...detail,
    // Text for the delete dialog (P-28 step 1).
    trashConfirmation: notice('AL-06', trashConfirmation(detail.asset.name, detail.versions.length)),
  });
});

/** POST …/versions/:versionId/download — short-lived address of the original (P-24 step 8). */
export const downloadHandler = validated({ params: VersionParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  res.json(await createDownloadUrl({ ...params, workspaceId: c.workspaceId, actor: c.actor }));
});

// ---------- P-27 organise ----------

/** PATCH /w/:slug/assets/:assetId — rename (rev check, G-10). */
export const renameAssetHandler = validated(
  { params: AssetParams, body: RenameAssetBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const asset = await renameAsset({
      workspaceId: c.workspaceId,
      assetId: params.assetId,
      ...body,
      actor: c.actor,
    });
    res.json({ asset, ...notice('GEN-11') });
  },
);

/** POST /w/:slug/projects/:projectId/assets/move — AL-10. */
export const moveAssetsHandler = validated(
  { params: ProjectAssetsParams, body: MoveAssetsBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const result = await moveAssets({
      ...body,
      workspaceId: c.workspaceId,
      projectId: params.projectId,
      actor: c.actor,
    });
    res.json({ moved: result.moved, ...notice('AL-10', { n: result.moved, folder: result.folderName }) });
  },
);

/** POST /w/:slug/projects/:projectId/assets/tags — add / remove tags; FD-25 lists skipped assets. */
export const tagAssetsHandler = validated(
  { params: ProjectAssetsParams, body: TagAssetsBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const result = await tagAssets({
      ...body,
      workspaceId: c.workspaceId,
      projectId: params.projectId,
      userId: c.userId,
      actor: c.actor,
    });
    res.json({
      updated: result.updated,
      skipped: result.skipped,
      ...(result.skipped.length ? notice('FD-25', { max: result.maxTags, items: 'tags' }) : notice('GEN-11')),
    });
  },
);

// ---------- P-28 Trash ----------

/** DELETE /w/:slug/assets/:assetId — move to Trash (AL-05 with Undo = restore). */
export const trashAssetHandler = validated({ params: AssetParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  const result = await trashAsset({ ...c, assetId: params.assetId });
  res.json({ ...result, ...notice('AL-05', { name: result.name, date: result.date }) });
});

/** POST /w/:slug/assets/:assetId/restore — AL-08 (Owner, Admin). */
export const restoreAssetHandler = validated({ params: AssetParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  const result = await restoreAsset({ workspaceId: c.workspaceId, assetId: params.assetId, actor: c.actor });
  res.json({ ...result, ...notice('AL-08', { name: result.name }) });
});

// ---------- P-22 / P-23 processing ----------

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
  res.status(202).json({ version: result.view, notice: notice('PC-06', { fileName: result.view.fileName }) });
}

/** POST …/retry-scan — P-23 after Scan failed. */
export const retryScanHandler = validated({ params: VersionParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  sendRetryResult(res, await retryScan({ ...c, ...params }));
});

/** POST …/retry-preview — P-23 after making the preview failed. */
export const retryPreviewHandler = validated({ params: VersionParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  sendRetryResult(res, await retryPreview({ ...c, ...params }));
});

// ---------- P-25 details ----------

/** GET /w/:slug/assets/:assetId/details — Details tab. */
export const getDetailsHandler = validated({ params: AssetParams }, async ({ params }, req, res) => {
  res.json(await getAssetDetails(ctx(req).workspaceId, params.assetId));
});

/** PUT /w/:slug/assets/:assetId/details — GEN-11 (+ AD-05); AD-01 asks first on an Approved version. */
export const updateDetailsHandler = validated(
  { params: AssetParams, body: UpdateDetailsBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const result = await updateAssetDetails({
      ...body,
      workspaceId: c.workspaceId,
      assetId: params.assetId,
      userId: c.userId,
      actor: c.actor,
    });
    res.json({
      ...result.page,
      notices: result.notices,
      warnings: result.warnings.map((w) => ({ field: w.field, ...notice(w.messageId, w.params ?? {}) })),
    });
  },
);

// ---------- P-30 UTM builder ----------

/** GET /w/:slug/assets/:assetId/utm?templateId= — saved values, or a template filled in. */
export const getUtmHandler = validated(
  { params: AssetParams, query: UtmBuilderQuery },
  async ({ params, query }, req, res) => {
    res.json(await getUtmBuilder(ctx(req).workspaceId, params.assetId, query.templateId ?? null));
  },
);

/** POST /w/:slug/assets/:assetId/utm/preview — live check; saves nothing. */
export const previewUtmHandler = validated(
  { params: AssetParams, body: UtmValuesBody },
  async ({ params, body }, req, res) => {
    res.json(
      await previewUtm({
        workspaceId: ctx(req).workspaceId,
        assetId: params.assetId,
        values: body.values,
        replaceExisting: body.replaceExisting,
      }),
    );
  },
);

/** PUT /w/:slug/assets/:assetId/utm — GEN-11; UT-09 / UT-10 ask first (409). */
export const saveUtmHandler = validated(
  { params: AssetParams, body: SaveUtmBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    res.json(
      await saveUtm({
        ...body,
        workspaceId: c.workspaceId,
        assetId: params.assetId,
        userId: c.userId,
        actor: c.actor,
      }),
    );
  },
);

// ---------- P-26 bulk edit ----------

/** GET /w/:slug/projects/:projectId/assets/bulk?ids= — grid rows. */
export const bulkRowsHandler = validated(
  { params: ProjectAssetsParams, query: BulkRowsQuery },
  async ({ params, query }, req, res) => {
    res.json({ rows: await getBulkRows(ctx(req).workspaceId, params.projectId, query.ids) });
  },
);

/** POST /w/:slug/projects/:projectId/assets/bulk-edit — BE-03 / BE-04; BE-02, BE-05, BE-06 otherwise. */
export const bulkEditHandler = validated(
  { params: ProjectAssetsParams, body: BulkEditBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const result = await bulkEdit({
      ...body,
      workspaceId: c.workspaceId,
      projectId: params.projectId,
      userId: c.userId,
      actor: c.actor,
    });
    res.json({ saved: result.saved, skipped: result.skipped, ...result.notice });
  },
);
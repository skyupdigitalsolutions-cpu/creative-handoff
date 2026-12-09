// File: src/modules/assets/asset-trash.service.ts

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { forbidden, notFound } from '../../errors/http-errors.js';
import { logger } from '../../lib/logger.js';
import { deleteObjectOrThrow } from '../../lib/storage/index.js';
import type { PermissionScope } from '../../permissions/matrix.js';
import { formatIstDate } from '../../utils/dates.js';
import { recordAudit, systemActor, type AuditActor } from '../audit/audit.service.js';
import { findProjectFolder } from '../folders/folder.service.js';
import {
  findProjectName,
  requireReadableProject,
  requireWritableProject,
} from '../projects/project.service.js';
import { deleteCommentsOfAsset } from '../comments/comment.service.js';
import { displayName, findUsersByIds } from '../users/user.service.js';
import { adjustStorageUsed } from '../workspaces/workspace.service.js';

import { AssetVersion } from './asset-version.model.js';
import { Asset, type AssetDoc } from './asset.model.js';

/**
 * P-28 Delete or restore an asset, and the purge after CFG-18.
 *
 * Trash keeps everything: versions, files and (from Week 3) comments and decisions, and the
 * storage still counts (BR-28.2) until the purge deletes them for good. Single versions can't
 * be deleted (BR-28.1).
 */

const retentionMs = () => cfg.get('CFG-18') * 1000;
const retentionDays = () => Math.round(cfg.get('CFG-18') / 86_400);

/** AL-06 confirmation text for the delete dialog. */
export function trashConfirmation(name: string, versions: number) {
  return { name, n: versions, days: retentionDays() };
}

export async function trashAsset(input: {
  workspaceId: string;
  assetId: string;
  userId: string;
  scope: PermissionScope;
  actor: AuditActor;
}): Promise<{ id: string; name: string; deletesOn: Date; date: string }> {
  const asset = await Asset.findOne({
    workspaceId: input.workspaceId,
    _id: input.assetId,
    state: 'active',
  }).lean();
  if (!asset) throw notFound('ASSET_NOT_FOUND');
  await requireWritableProject(input.workspaceId, asset.projectId);

  // Members: only assets they uploaded, and only while no version has a client decision.
  if (input.scope === 'own') {
    if (asset.createdBy !== input.userId) throw forbidden();
    if (await hasClientDecision(input.workspaceId, asset._id)) {
      throw new AppError({ status: 403, code: 'ASSET_HAS_DECISIONS', messageId: 'AL-07' });
    }
  }

  const now = new Date();
  const deletesOn = new Date(now.getTime() + retentionMs());
  await withTransaction(async (session) => {
    const result = await Asset.updateOne(
      { workspaceId: input.workspaceId, _id: asset._id, state: 'active' },
      { $set: { state: 'in_trash', trashedAt: now, trashedBy: input.userId, previousState: 'active' } },
      { session },
    );
    if (result.modifiedCount !== 1) throw notFound('ASSET_NOT_FOUND');
    await recordAudit(
      input.actor,
      {
        action: 'ASSET_TRASHED',
        workspaceId: input.workspaceId,
        entityType: 'asset',
        entityId: asset._id,
        metadata: { name: asset.name, projectId: asset.projectId },
      },
      session,
    );
    // Week 3: open tasks linked to the asset show "(in Trash)"; review links stop showing it
    // because they only ever list Active assets.
  });
  return { id: asset._id, name: asset.name, deletesOn, date: formatIstDate(deletesOn) };
}

/** Decisions arrive with review links (Week 3); until then no asset has one. */
async function hasClientDecision(_workspaceId: string, _assetId: string): Promise<boolean> {
  return Promise.resolve(false);
}

export async function restoreAsset(input: {
  workspaceId: string;
  assetId: string;
  actor: AuditActor;
}): Promise<{ id: string; name: string; folderId: string | null }> {
  const asset = await Asset.findOne({
    workspaceId: input.workspaceId,
    _id: input.assetId,
    state: 'in_trash',
  }).lean();
  if (!asset) throw notFound('ASSET_NOT_FOUND');

  // AL-09: the project must come back first.
  try {
    await requireReadableProject(input.workspaceId, asset.projectId);
  } catch {
    const project = await findProjectName(input.workspaceId, asset.projectId);
    if (!project) throw notFound('ASSET_NOT_FOUND');
    throw new AppError({ status: 409, code: 'PROJECT_IN_TRASH', messageId: 'AL-09', params: { project } });
  }
  await requireWritableProject(input.workspaceId, asset.projectId);

  // Back to its folder, or the project root if the folder is gone (BR-18.1).
  const folderId =
    asset.folderId && (await findProjectFolder(input.workspaceId, asset.projectId, asset.folderId))
      ? asset.folderId
      : null;

  await withTransaction(async (session) => {
    const result = await Asset.updateOne(
      { workspaceId: input.workspaceId, _id: asset._id, state: 'in_trash' },
      { $set: { state: 'active', folderId, trashedAt: null, trashedBy: null, previousState: null } },
      { session },
    );
    if (result.modifiedCount !== 1) throw notFound('ASSET_NOT_FOUND');
    await recordAudit(
      input.actor,
      {
        action: 'ASSET_RESTORED',
        workspaceId: input.workspaceId,
        entityType: 'asset',
        entityId: asset._id,
        metadata: { name: asset.name, projectId: asset.projectId, folderId },
      },
      session,
    );
  });
  return { id: asset._id, name: asset.name, folderId };
}

export interface TrashedAssetItem {
  type: 'asset';
  id: string;
  name: string;
  project: { id: string; name: string };
  trashedAt: Date | null;
  trashedBy: { id: string | null; name: string };
  deletesOn: Date | null;
}

/** Assets on the Trash page (P-20 step 3, P-28 step 3). */
export async function listTrashedAssets(workspaceId: string): Promise<TrashedAssetItem[]> {
  const rows = await Asset.find({ workspaceId, state: 'in_trash' }).sort({ trashedAt: -1 }).limit(500).lean();
  const userIds = rows.map((r) => r.trashedBy).filter((id): id is string => Boolean(id));
  const users = await findUsersByIds(userIds);
  const projectIds = [...new Set(rows.map((r) => r.projectId))];
  const projects = new Map(
    await Promise.all(
      projectIds.map(async (id) => [id, (await findProjectName(workspaceId, id)) ?? ''] as const),
    ),
  );
  return rows.map((r) => ({
    type: 'asset' as const,
    id: r._id,
    name: r.name,
    project: { id: r.projectId, name: projects.get(r.projectId) ?? '' },
    trashedAt: r.trashedAt ?? null,
    trashedBy: {
      id: r.trashedBy ?? null,
      name: r.trashedBy ? displayName(users.get(r.trashedBy)) : 'Unknown',
    },
    deletesOn: r.trashedAt ? new Date(r.trashedAt.getTime() + retentionMs()) : null,
  }));
}

// ---------------------------------------------------------------------------------------------
// Purge (P-28 step 4, P-20 step 5)
// ---------------------------------------------------------------------------------------------

/**
 * Deletes an asset for good: every version's original, previews and quarantined copy first,
 * then the database rows, and gives the storage back. If storage fails, nothing is removed
 * from the database and the next clean-up run tries again.
 */
async function purgeAsset(
  asset: Pick<AssetDoc, '_id' | 'workspaceId' | 'name' | 'projectId'>,
): Promise<boolean> {
  const versions = await AssetVersion.find({ workspaceId: asset.workspaceId, assetId: asset._id }).lean();
  for (const v of versions) {
    const keys = [v.storageKey, v.previewKeys?.thumbnail, v.previewKeys?.preview, v.previewKeys?.poster];
    for (const key of keys) if (key) await deleteObjectOrThrow(key);
    if (v.quarantineKey) await deleteObjectOrThrow(v.quarantineKey, 'quarantine');
  }
  const freed = versions.reduce((sum, v) => sum + (v.countedBytes ?? 0), 0);

  return withTransaction(async (session) => {
    const removed = await Asset.deleteOne({ workspaceId: asset.workspaceId, _id: asset._id }, { session });
    if (removed.deletedCount !== 1) return false;
    await AssetVersion.deleteMany({ workspaceId: asset.workspaceId, assetId: asset._id }, { session });
    if (freed > 0) await adjustStorageUsed(asset.workspaceId, -freed, session);
    await deleteCommentsOfAsset(asset.workspaceId, asset._id, session);
    // Decisions (Week 3 Day 4) are removed here too once they exist.
    await recordAudit(
      systemActor(),
      {
        action: 'ASSET_PURGED',
        workspaceId: asset.workspaceId,
        entityType: 'asset',
        entityId: asset._id,
        metadata: {
          name: asset.name,
          projectId: asset.projectId,
          versions: versions.length,
          freedBytes: freed,
        },
      },
      session,
    );
    return true;
  });
}

/** Assets whose CFG-18 Trash period has ended. Runs in the clean-up job across workspaces. */
export async function purgeExpiredAssets(now = new Date()): Promise<number> {
  const due = await Asset.find({
    state: 'in_trash',
    trashedAt: { $lte: new Date(now.getTime() - retentionMs()) },
  })
    .setOptions({ skipTenantCheck: true })
    .select({ _id: 1, workspaceId: 1, name: 1, projectId: 1 })
    .limit(100)
    .lean();
  let purged = 0;
  for (const asset of due) {
    try {
      if (await purgeAsset(asset)) purged += 1;
    } catch (error) {
      logger.error({ err: error, assetId: asset._id }, 'Asset purge failed; will retry next run');
    }
  }
  return purged;
}

/** Every asset of a project being purged (P-20 step 5), whatever its state. */
export async function purgeProjectAssets(workspaceId: string, projectId: string): Promise<void> {
  const assets = await Asset.find({ workspaceId, projectId })
    .select({ _id: 1, workspaceId: 1, name: 1, projectId: 1 })
    .lean();
  // Errors propagate so the project itself isn't deleted while files remain.
  for (const asset of assets) await purgeAsset(asset);
}
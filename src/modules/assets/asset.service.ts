// File: src/modules/assets/asset.service.ts

import type { ClientSession } from 'mongoose';

import { fileKindOf, type ProcessingState, type ReviewState } from '../../shared/enums/index.js';

import { AssetVersion } from './asset-version.model.js';
import { Asset } from './asset.model.js';

/**
 * Asset functions other modules use: uploads create assets here (P-21); projects, folders and
 * tags ask for counts and clean-up here, so no other module reads the asset collections.
 */

export interface StoredFile {
  workspaceId: string;
  projectId: string;
  folderId: string | null;
  assetId: string;
  fileName: string;
  fileType: string;
  contentType: string;
  sizeBytes: number;
  storageKey: string;
  storageETag: string | null;
  uploadedBy: string;
}

export interface CreatedAsset {
  asset: { id: string; name: string; projectId: string; folderId: string | null };
  version: { id: string; number: number; processingState: ProcessingState };
}

/** "banner_v1.final.png" → "banner_v1.final" (P-21 step 8). */
export function assetNameFromFile(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const base = (dot > 0 ? fileName.slice(0, dot) : fileName).trim();
  return (base || fileName).slice(0, 200);
}

/** Lower-case form used for the A–Z sort (P-24 step 5). */
export const assetNameKey = (name: string) => name.trim().toLowerCase();

/** Creates the Asset (Active) and Version 1 (Uploaded) inside the caller's transaction. */
export async function createAssetWithFirstVersion(
  file: StoredFile,
  session: ClientSession,
): Promise<CreatedAsset> {
  const [version] = await AssetVersion.create(
    [
      {
        workspaceId: file.workspaceId,
        assetId: file.assetId,
        projectId: file.projectId,
        number: 1,
        fileName: file.fileName,
        fileType: file.fileType,
        contentType: file.contentType,
        sizeBytes: file.sizeBytes,
        storageKey: file.storageKey,
        storageETag: file.storageETag,
        processingState: 'uploaded',
        countedBytes: file.sizeBytes,
        uploadedBy: file.uploadedBy,
      },
    ],
    { session },
  );
  if (!version) throw new Error('Version was not created');

  const name = assetNameFromFile(file.fileName);
  const [asset] = await Asset.create(
    [
      {
        _id: file.assetId,
        workspaceId: file.workspaceId,
        projectId: file.projectId,
        folderId: file.folderId,
        name,
        nameKey: assetNameKey(name),
        fileKind: fileKindOf(file.fileType),
        fileNames: [file.fileName],
        latestProcessingState: 'uploaded',
        latestVersionId: version._id,
        latestVersionNumber: 1,
        createdBy: file.uploadedBy,
      },
    ],
    { session },
  );
  if (!asset) throw new Error('Asset was not created');

  return {
    asset: { id: asset._id, name: asset.name, projectId: asset.projectId, folderId: asset.folderId ?? null },
    version: { id: version._id, number: version.number, processingState: version.processingState },
  };
}

/** Version summary for an already-completed upload (idempotent completion). */
export async function getVersionSummary(
  workspaceId: string,
  versionId: string,
): Promise<{ id: string; number: number; processingState: ProcessingState } | null> {
  const version = await AssetVersion.findOne({ workspaceId, _id: versionId }).lean();
  return version
    ? { id: version._id, number: version.number, processingState: version.processingState }
    : null;
}

// ---------------------------------------------------------------------------------------------
// Counts and clean-up for projects, folders and tags
// ---------------------------------------------------------------------------------------------

/** Active assets per project (PR-03 / PR-06 dialogs and project cards). */
export async function countActiveAssetsByProject(
  workspaceId: string,
  projectIds: string[],
): Promise<Map<string, number>> {
  if (projectIds.length === 0) return new Map();
  const rows = await Asset.aggregate<{ _id: string; n: number }>([
    { $match: { workspaceId, projectId: { $in: projectIds }, state: 'active' } },
    { $group: { _id: '$projectId', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.n]));
}

/** Assets (Active or in Trash) using each tag, for the tag list (P-18). */
export async function countAssetsByTag(workspaceId: string): Promise<Map<string, number>> {
  const rows = await Asset.aggregate<{ _id: string; n: number }>([
    { $match: { workspaceId, tagIds: { $exists: true, $ne: [] } } },
    { $unwind: '$tagIds' },
    { $group: { _id: '$tagIds', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.n]));
}

/**
 * Assets in a folder, including ones in Trash: a folder holding a trashed asset isn't empty,
 * so restoring the asset can put it back where it was (PR-11, P-28 step 3).
 */
export function countAssetsInFolder(workspaceId: string, folderId: string): Promise<number> {
  return Asset.countDocuments({ workspaceId, folderId });
}

/** Deleting a tag removes it from every asset (P-18). */
export async function removeTagFromAssets(
  workspaceId: string,
  tagId: string,
  session?: ClientSession,
): Promise<void> {
  await Asset.updateMany(
    { workspaceId, tagIds: tagId },
    { $pull: { tagIds: tagId } },
    session ? { session } : {},
  );
}

/**
 * Keeps the library's copy of the newest version's state up to date (P-24 processing badge
 * and filter). Only the asset's newest version changes it.
 */
export async function syncLatestProcessingState(
  version: { workspaceId: string; assetId: string; _id: string },
  state: ProcessingState,
  session?: ClientSession,
): Promise<void> {
  await Asset.updateOne(
    { workspaceId: version.workspaceId, _id: version.assetId, latestVersionId: version._id },
    { $set: { latestProcessingState: state } },
    { ...(session ? { session } : {}), timestamps: false },
  );
}

// ---------------------------------------------------------------------------------------------
// Review state (BPD §4.7): "In review" while the asset is in an Active review link
// ---------------------------------------------------------------------------------------------

/**
 * Applies which assets of a project are in at least one Active review link ("all" for a
 * Whole-project link). Only undecided current versions move between Not in review and
 * In review; Approved and Changes requested stay as they are. The asset keeps a copy for the
 * library badge and filter. The review-links module calls this after every link change.
 */
export async function applyReviewCoverage(
  workspaceId: string,
  projectId: string,
  covered: 'all' | string[],
  session?: ClientSession,
): Promise<void> {
  const assets = await Asset.find({ workspaceId, projectId, currentVersionId: { $ne: null } })
    .select({ _id: 1, currentVersionId: 1, state: 1 })
    .session(session ?? null)
    .lean();
  const coveredSet = covered === 'all' ? null : new Set(covered);
  const isIn = (a: { _id: string; state: string }) =>
    a.state === 'active' && (!coveredSet || coveredSet.has(a._id));
  const inAssets = assets.filter(isIn);
  const outAssets = assets.filter((a) => !isIn(a));
  const opts = { ...(session ? { session } : {}), timestamps: false };

  const move = async (rows: typeof assets, from: ReviewState, to: ReviewState) => {
    if (rows.length === 0) return;
    await AssetVersion.updateMany(
      { workspaceId, _id: { $in: rows.map((a) => a.currentVersionId!) }, reviewState: from },
      { $set: { reviewState: to } },
      opts,
    );
    await Asset.updateMany(
      { workspaceId, _id: { $in: rows.map((a) => a._id) }, reviewState: from },
      { $set: { reviewState: to } },
      opts,
    );
  };
  await move(inAssets, 'not_in_review', 'in_review');
  await move(outAssets, 'in_review', 'not_in_review');
}

/**
 * A new current version (§4.6): it starts In review when the asset is in an Active link and
 * the version has no decision yet; the asset's badge follows the new current version.
 */
export async function syncCurrentReviewState(
  workspaceId: string,
  assetId: string,
  versionId: string,
  inActiveLink: boolean,
  session?: ClientSession,
): Promise<void> {
  const opts = { ...(session ? { session } : {}), timestamps: false };
  const version = await AssetVersion.findOneAndUpdate(
    { workspaceId, _id: versionId, reviewState: inActiveLink ? 'not_in_review' : 'in_review' },
    { $set: { reviewState: inActiveLink ? 'in_review' : 'not_in_review' } },
    { ...opts, returnDocument: 'after' },
  ).lean();
  const state =
    version?.reviewState ??
    (
      await AssetVersion.findOne({ workspaceId, _id: versionId })
        .select({ reviewState: 1 })
        .session(session ?? null)
        .lean()
    )?.reviewState ??
    'not_in_review';
  await Asset.updateOne({ workspaceId, _id: assetId }, { $set: { reviewState: state } }, opts);
}
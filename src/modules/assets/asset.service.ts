// File: src/modules/assets/asset.service.ts

import type { ClientSession } from 'mongoose';

import {
  fileKindOf,
  type FileKind,
  type ProcessingState,
  type ReviewState,
} from '../../shared/enums/index.js';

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

// ---------------------------------------------------------------------------------------------
// New versions (P-41)
// ---------------------------------------------------------------------------------------------

export interface NewVersionTarget {
  asset: { id: string; name: string; projectId: string; folderId: string | null };
  /** Versions so far. Numbers are given in order and never reused, so this is also the top number. */
  versionCount: number;
  /** Kind of the version shown on the asset page (current, or newest while none is current). */
  currentKind: FileKind;
}

/** The Active asset a new version goes to, or null when it doesn't exist or is in Trash. */
export async function getNewVersionTarget(
  workspaceId: string,
  assetId: string,
): Promise<NewVersionTarget | null> {
  const asset = await Asset.findOne({ workspaceId, _id: assetId, state: 'active' }).lean();
  if (!asset) return null;
  const shownId = asset.currentVersionId ?? asset.latestVersionId;
  const shown = shownId
    ? await AssetVersion.findOne({ workspaceId, _id: shownId }).select({ fileType: 1 }).lean()
    : null;
  return {
    asset: { id: asset._id, name: asset.name, projectId: asset.projectId, folderId: asset.folderId ?? null },
    versionCount: asset.latestVersionNumber ?? 0,
    currentKind: shown ? fileKindOf(shown.fileType) : asset.fileKind,
  };
}

export type NextVersionResult =
  { ok: true; created: CreatedAsset } | { ok: false; reason: 'asset_unavailable' | 'version_limit' };

/**
 * Creates the next version of an existing asset inside the caller's transaction (P-41 step 5).
 * The number is taken with an atomic increment on the asset, so two uploads finishing together
 * get different numbers in completion order (BR-41.2). The limit (CFG-37) is part of the same
 * condition, so it can't be passed by uploads finishing at the same moment.
 * Earlier versions are never touched (BR-41.1); details, UTM and decisions stay (BR-41.4/41.5).
 */
export async function createNextVersion(
  file: Omit<StoredFile, 'folderId'> & { notifyReviewers: boolean },
  maxVersions: number,
  session: ClientSession,
): Promise<NextVersionResult> {
  const asset = await Asset.findOneAndUpdate(
    {
      workspaceId: file.workspaceId,
      _id: file.assetId,
      state: 'active',
      latestVersionNumber: { $lt: maxVersions },
    },
    { $inc: { latestVersionNumber: 1 }, $addToSet: { fileNames: file.fileName } },
    { session, returnDocument: 'after' },
  ).lean();
  if (!asset) {
    const exists = await Asset.exists({
      workspaceId: file.workspaceId,
      _id: file.assetId,
      state: 'active',
    }).session(session);
    return { ok: false, reason: exists ? 'version_limit' : 'asset_unavailable' };
  }

  const number = asset.latestVersionNumber;
  const [version] = await AssetVersion.create(
    [
      {
        workspaceId: file.workspaceId,
        assetId: file.assetId,
        projectId: asset.projectId,
        number,
        fileName: file.fileName,
        fileType: file.fileType,
        contentType: file.contentType,
        sizeBytes: file.sizeBytes,
        storageKey: file.storageKey,
        storageETag: file.storageETag,
        processingState: 'uploaded',
        countedBytes: file.sizeBytes,
        uploadedBy: file.uploadedBy,
        notifyReviewers: file.notifyReviewers,
      },
    ],
    { session },
  );
  if (!version) throw new Error('Version was not created');
  // The library badge shows the newest version's processing state (P-24); the current version
  // and the review badge stay as they are until this one is Available (P-41 step 6).
  await Asset.updateOne(
    { workspaceId: file.workspaceId, _id: file.assetId },
    { $set: { latestVersionId: version._id, latestProcessingState: 'uploaded' } },
    { session, timestamps: false },
  );
  return {
    ok: true,
    created: {
      asset: {
        id: asset._id,
        name: asset.name,
        projectId: asset.projectId,
        folderId: asset.folderId ?? null,
      },
      version: { id: version._id, number: version.number, processingState: version.processingState },
    },
  };
}

/** Name, project and folder of an asset, for an already-completed new-version upload. */
export async function getAssetBrief(
  workspaceId: string,
  assetId: string,
): Promise<CreatedAsset['asset'] | null> {
  const asset = await Asset.findOne({ workspaceId, _id: assetId })
    .select({ name: 1, projectId: 1, folderId: 1 })
    .lean();
  return asset
    ? { id: asset._id, name: asset.name, projectId: asset.projectId, folderId: asset.folderId ?? null }
    : null;
}

// ---------------------------------------------------------------------------------------------
// History (P-42)
// ---------------------------------------------------------------------------------------------

export interface HistorySubject {
  asset: {
    id: string;
    name: string;
    projectId: string;
    state: 'active' | 'in_trash';
    currentVersionId: string | null;
    createdAt: Date;
  };
  versions: {
    id: string;
    number: number;
    fileName: string;
    fileType: string;
    sizeBytes: number;
    processingState: ProcessingState;
    reviewState: ReviewState;
    uploadedBy: string;
    createdAt: Date;
  }[];
}

/** The asset (Active or in Trash) and all its versions, newest first; null when it doesn't exist. */
export async function getHistorySubject(
  workspaceId: string,
  assetId: string,
): Promise<HistorySubject | null> {
  const asset = await Asset.findOne({
    workspaceId,
    _id: assetId,
    state: { $in: ['active', 'in_trash'] },
  }).lean();
  if (!asset) return null;
  const versions = await AssetVersion.find({ workspaceId, assetId }).sort({ number: -1 }).lean();
  return {
    asset: {
      id: asset._id,
      name: asset.name,
      projectId: asset.projectId,
      state: asset.state,
      currentVersionId: asset.currentVersionId ?? null,
      createdAt: asset.createdAt,
    },
    versions: versions.map((v) => ({
      id: v._id,
      number: v.number,
      fileName: v.fileName,
      fileType: v.fileType,
      sizeBytes: v.sizeBytes,
      processingState: v.processingState,
      reviewState: v.reviewState,
      uploadedBy: v.uploadedBy,
      createdAt: v.createdAt,
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Comments (P-34)
// ---------------------------------------------------------------------------------------------

export interface CommentTarget {
  assetId: string;
  assetName: string;
  projectId: string;
  assetState: 'active' | 'in_trash';
  version: {
    id: string;
    number: number;
    kind: FileKind;
    durationSec: number | null;
    /** Only versions people can see (Available, with or without a preview) take comments. */
    viewable: boolean;
  };
  current: { id: string; number: number } | null;
}

/** The version a comment is for; null unless it belongs to this asset in this workspace (FR-01). */
export async function findCommentTarget(
  workspaceId: string,
  assetId: string,
  versionId: string,
): Promise<CommentTarget | null> {
  const asset = await Asset.findOne({ workspaceId, _id: assetId }).lean();
  if (!asset) return null;
  const ids = [versionId, ...(asset.currentVersionId ? [asset.currentVersionId] : [])];
  const rows = await AssetVersion.find({ workspaceId, assetId, _id: { $in: ids } }).lean();
  const version = rows.find((v) => v._id === versionId);
  if (!version) return null;
  const current = rows.find((v) => v._id === asset.currentVersionId) ?? null;
  return {
    assetId: asset._id,
    assetName: asset.name,
    projectId: asset.projectId,
    assetState: asset.state,
    version: {
      id: version._id,
      number: version.number,
      kind: fileKindOf(version.fileType),
      durationSec: version.media?.durationSec ?? null,
      viewable: version.processingState === 'available' || version.processingState === 'available_no_preview',
    },
    current: current ? { id: current._id, number: current.number } : null,
  };
}

/** The asset's current version, or null while none is Available (or the asset doesn't exist). */
export async function findCurrentVersionId(workspaceId: string, assetId: string): Promise<string | null> {
  const asset = await Asset.findOne({ workspaceId, _id: assetId }).select({ currentVersionId: 1 }).lean();
  return asset?.currentVersionId ?? null;
}

/** Next pin number on a version, taken atomically so two pins never share a number. */
export async function nextPinNumber(
  workspaceId: string,
  versionId: string,
  session: ClientSession,
): Promise<number> {
  const row = await AssetVersion.findOneAndUpdate(
    { workspaceId, _id: versionId },
    { $inc: { pinCount: 1 } },
    { session, returnDocument: 'after', timestamps: false },
  )
    .select({ pinCount: 1 })
    .lean();
  if (!row) throw new Error('Version not found for pin number');
  return row.pinCount;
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
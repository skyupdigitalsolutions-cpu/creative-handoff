// File: src/modules/assets/review-access.service.ts

import type { ClientSession } from 'mongoose';

import { cfg } from '../../config/cfg.service.js';
import { presignGetObject } from '../../lib/storage/index.js';
import {
  fileKindOf,
  type FileKind,
  type ProcessingState,
  type ReviewState,
} from '../../shared/enums/index.js';

import { AssetVersion } from './asset-version.model.js';
import { Asset } from './asset.model.js';

/**
 * Asset data for review links (P-31 to P-33). Guest pages get only what BR-33.4 allows: no
 * tags, internal notes, custom fields, uploader emails or storage keys; files only through
 * short-lived addresses (CFG-31).
 */

const AVAILABLE: ProcessingState[] = ['available', 'available_no_preview'];

/** Assets for a new or edited link: which exist in the project, and which are ready (RL-02). */
export async function checkAssetsForLink(
  workspaceId: string,
  projectId: string,
  assetIds: string[],
  session?: ClientSession,
): Promise<{ ready: string[]; notReady: { id: string; name: string }[]; missing: string[] }> {
  const ids = [...new Set(assetIds)];
  const rows = await Asset.find({ workspaceId, projectId, state: 'active', _id: { $in: ids } })
    .select({ _id: 1, name: 1, currentVersionId: 1 })
    .session(session ?? null)
    .lean();
  const found = new Map(rows.map((r) => [r._id, r]));
  return {
    // A current version exists only once a version is Available (§4.6).
    ready: ids.filter((id) => found.get(id)?.currentVersionId),
    notReady: ids
      .filter((id) => found.has(id) && !found.get(id)!.currentVersionId)
      .map((id) => ({ id, name: found.get(id)!.name })),
    missing: ids.filter((id) => !found.has(id)),
  };
}

/** Number of assets a link shows right now (BR-31.2 for Whole-project links). */
export async function countReviewableAssets(
  workspaceId: string,
  projectId: string,
  target: 'all' | string[],
): Promise<number> {
  return Asset.countDocuments({
    workspaceId,
    projectId,
    state: 'active',
    currentVersionId: { $ne: null },
    ...(target === 'all' ? {} : { _id: { $in: target } }),
  });
}

export interface ReviewAssetCard {
  id: string;
  name: string;
  fileKind: FileKind;
  reviewState: ReviewState;
  currentVersion: { id: string; number: number; label: string };
  thumbnailUrl: string | null;
}

const ttl = () => cfg.get('CFG-31').downloadSec;
const sign = (key: string | null | undefined) => (key ? presignGetObject(key, ttl()) : Promise.resolve(null));

/** The review home grid (P-33 step 4): Active assets with an Available current version. */
export async function listReviewAssets(
  workspaceId: string,
  projectId: string,
  target: 'all' | string[],
): Promise<ReviewAssetCard[]> {
  const assets = await Asset.find({
    workspaceId,
    projectId,
    state: 'active',
    currentVersionId: { $ne: null },
    ...(target === 'all' ? {} : { _id: { $in: target } }),
  })
    .sort({ createdAt: -1, _id: -1 })
    .limit(cfg.get('CFG-50') * 5)
    .lean();
  const versions = await AssetVersion.find({
    workspaceId,
    _id: { $in: assets.map((a) => a.currentVersionId!) },
  })
    .select({ number: 1, previewKeys: 1, reviewState: 1 })
    .lean();
  const byId = new Map(versions.map((v) => [v._id, v]));
  return Promise.all(
    assets
      .filter((a) => byId.has(a.currentVersionId!))
      .map(async (a) => {
        const v = byId.get(a.currentVersionId!)!;
        return {
          id: a._id,
          name: a.name,
          fileKind: a.fileKind,
          reviewState: v.reviewState,
          currentVersion: { id: v._id, number: v.number, label: `V${v.number}` },
          thumbnailUrl: await sign(v.previewKeys?.thumbnail),
        };
      }),
  );
}

export interface ReviewVersion {
  id: string;
  number: number;
  label: string;
  fileName: string;
  fileType: string;
  fileKind: FileKind;
  sizeBytes: number;
  reviewState: ReviewState;
  isCurrent: boolean;
  /** True when the file type never has a preview (PSD, AI, ZIP): show a file icon. */
  hasPreview: boolean;
  media: {
    width: number | null;
    height: number | null;
    durationSec: number | null;
    pages: number | null;
  } | null;
  /** Short-lived addresses. `playback` is the original video (no transcoding). */
  urls: { thumbnail: string | null; preview: string | null; poster: string | null; playback: string | null };
  createdAt: Date;
}

/**
 * Campaign details a reviewer may see when the link shows details (P-25 "Shown to reviewers"
 * column). Never internal notes, custom fields or tags (BR-33.4). Plain text (BR-25.1).
 */
export interface ReviewerDetails {
  headline: string;
  primaryText: string;
  description: string;
  cta: string | null;
  landingUrl: string;
  finalUrl: string;
  language: string | null;
  platforms: string[];
  format: string | null;
}

export interface ReviewAssetDetail {
  asset: { id: string; name: string; fileKind: FileKind; reviewState: ReviewState };
  details: ReviewerDetails;
  current: { id: string; number: number };
  version: ReviewVersion;
  /** Available versions, newest first (only when older versions may be shown, CFG-52). */
  versions: { id: string; number: number; label: string; isCurrent: boolean; createdAt: Date }[];
}

/**
 * One asset in a link (P-33 step 5). `versionId` null = the current version. Returns null
 * when the asset isn't shown on the link any more (RV-08) or the version isn't available.
 */
export async function getReviewAsset(input: {
  workspaceId: string;
  projectId: string;
  assetId: string;
  target: 'all' | string[];
  versionId: string | null;
  showOlderVersions: boolean;
}): Promise<ReviewAssetDetail | null> {
  if (input.target !== 'all' && !input.target.includes(input.assetId)) return null;
  const asset = await Asset.findOne({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    _id: input.assetId,
    state: 'active',
    currentVersionId: { $ne: null },
  }).lean();
  if (!asset?.currentVersionId) return null;

  const wanted = input.versionId ?? asset.currentVersionId;
  if (wanted !== asset.currentVersionId && !input.showOlderVersions) return null;
  const versions = await AssetVersion.find({
    workspaceId: input.workspaceId,
    assetId: asset._id,
    processingState: { $in: AVAILABLE },
  })
    .sort({ number: -1 })
    .lean();
  const v = versions.find((x) => x._id === wanted);
  const current = versions.find((x) => x._id === asset.currentVersionId);
  if (!v || !current) return null;

  const kind = fileKindOf(v.fileType);
  const [thumbnail, preview, poster, playback] = await Promise.all([
    sign(v.previewKeys?.thumbnail),
    sign(v.previewKeys?.preview),
    sign(v.previewKeys?.poster),
    kind === 'video' ? presignGetObject(v.storageKey, ttl()) : Promise.resolve(null),
  ]);
  const d = asset.details;
  return {
    details: {
      headline: d?.headline ?? '',
      primaryText: d?.primaryText ?? '',
      description: d?.description ?? '',
      cta: d?.cta === 'Other' ? (d.ctaOther ?? 'Other') : (d?.cta ?? null),
      landingUrl: d?.landingUrl ?? '',
      finalUrl: asset.utm?.finalUrl ?? '',
      language: d?.language ?? null,
      platforms: d?.platforms ?? [],
      format: d?.format ?? null,
    },
    asset: {
      id: asset._id,
      name: asset.name,
      fileKind: asset.fileKind,
      reviewState: current.reviewState,
    },
    current: { id: current._id, number: current.number },
    version: {
      id: v._id,
      number: v.number,
      label: `V${v.number}`,
      fileName: v.fileName,
      fileType: v.fileType,
      fileKind: kind,
      sizeBytes: v.sizeBytes,
      reviewState: v.reviewState,
      isCurrent: v._id === current._id,
      hasPreview: cfg.get('CFG-24').withPreview.includes(v.fileType),
      media:
        v.processingState === 'available' && v.media
          ? {
              width: v.media.width ?? null,
              height: v.media.height ?? null,
              durationSec: v.media.durationSec ?? null,
              pages: v.media.pages ?? null,
            }
          : null,
      urls: { thumbnail, preview, poster, playback },
      createdAt: v.createdAt,
    },
    versions: input.showOlderVersions
      ? versions.map((x) => ({
          id: x._id,
          number: x.number,
          label: `V${x.number}`,
          isCurrent: x._id === current._id,
          createdAt: x.createdAt,
        }))
      : [],
  };
}

/** The stored file of a version shown on a link, for a guest download (P-33, RV-12). */
export async function findReviewFile(
  workspaceId: string,
  assetId: string,
  versionId: string,
): Promise<{ storageKey: string; fileName: string; sizeBytes: number; number: number } | null> {
  const v = await AssetVersion.findOne({
    workspaceId,
    assetId,
    _id: versionId,
    processingState: { $in: AVAILABLE },
  }).lean();
  return v
    ? { storageKey: v.storageKey, fileName: v.fileName, sizeBytes: v.sizeBytes, number: v.number }
    : null;
}

/**
 * Light check for comments (P-34, BR-34.2): is this version of this asset shown on the link?
 * `versionId` null = the current version. Older versions only when CFG-52 allows them.
 */
export async function findReviewVersion(input: {
  workspaceId: string;
  projectId: string;
  assetId: string;
  target: 'all' | string[];
  versionId: string | null;
  showOlderVersions: boolean;
}): Promise<{ versionId: string; number: number; isCurrent: boolean } | null> {
  if (input.target !== 'all' && !input.target.includes(input.assetId)) return null;
  const asset = await Asset.findOne({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    _id: input.assetId,
    state: 'active',
    currentVersionId: { $ne: null },
  })
    .select({ currentVersionId: 1 })
    .lean();
  if (!asset?.currentVersionId) return null;
  const wanted = input.versionId ?? asset.currentVersionId;
  if (wanted !== asset.currentVersionId && !input.showOlderVersions) return null;
  const version = await AssetVersion.findOne({
    workspaceId: input.workspaceId,
    assetId: asset._id,
    _id: wanted,
    processingState: { $in: AVAILABLE },
  })
    .select({ number: 1 })
    .lean();
  return version
    ? { versionId: version._id, number: version.number, isCurrent: version._id === asset.currentVersionId }
    : null;
}
// File: src/modules/assets/library.service.ts

import type { ClientSession } from 'mongoose';

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { notFound, revisionConflict } from '../../errors/http-errors.js';
import { presignGetObject } from '../../lib/storage/index.js';
import type { FileKind, ProcessingState, ReviewState } from '../../shared/enums/index.js';
import { formatMessage, type MessageId, type MessageParams } from '../../shared/messages/index.js';
import { formatIstDateTime } from '../../utils/dates.js';
import { containsRegex, decodeCursor, encodeCursor, pageSize, type Page } from '../../utils/pagination.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { findProjectFolder } from '../folders/folder.service.js';
import { requireReadableProject, requireWritableProject } from '../projects/project.service.js';
import {
  findOrCreateTags,
  findTagIdsByNames,
  findTagIdsMatching,
  findTagsByIds,
} from '../tags/tag.service.js';
import { displayName, findUsersByIds } from '../users/user.service.js';

import { AssetVersion } from './asset-version.model.js';
import { Asset, type AssetDoc } from './asset.model.js';
import { assetNameKey } from './asset.service.js';
import { getVersionView, type VersionView } from './processing.service.js';

/**
 * Asset library (P-24): browse, search, filter, open and download; and organising (P-27):
 * rename, move to a folder, add and remove tags.
 *
 * Every query is limited to one workspace and one project (BR-24.1); search text is escaped,
 * so "%" or a quote is plain text (AC-24.3). Nothing in storage is public: thumbnails and
 * downloads are short-lived addresses (BR-24.3).
 */

const AVAILABLE: ProcessingState[] = ['available', 'available_no_preview'];

export interface AssetCard {
  id: string;
  projectId: string;
  folderId: string | null;
  name: string;
  fileKind: FileKind;
  tags: { id: string; name: string }[];
  /** Newest version ("V3"); its processing state is the badge while it isn't Available. */
  latestVersion: { id: string | null; number: number; label: string; processingState: ProcessingState };
  currentVersionId: string | null;
  /** Thumbnail of the current version (CFG-31), when it has one. */
  thumbnailUrl: string | null;
  /** The current version's review state (§4.7); null until a version is Available. */
  reviewState: ReviewState | null;
  /** Comment counts arrive with comments (Week 3). */
  comments: { total: number; open: number };
  uploadedBy: { id: string; name: string };
  createdAt: Date;
  updatedAt: Date;
  rev: number;
}

async function toCards(rows: AssetDoc[]): Promise<AssetCard[]> {
  if (rows.length === 0) return [];
  const workspaceId = rows[0]!.workspaceId;
  const currentIds = rows.map((r) => r.currentVersionId).filter((id): id is string => Boolean(id));
  const [versions, tags, users] = await Promise.all([
    currentIds.length
      ? AssetVersion.find({ workspaceId, _id: { $in: currentIds } })
          .select({ previewKeys: 1, processingState: 1 })
          .lean()
      : Promise.resolve([]),
    findTagsByIds(
      workspaceId,
      rows.flatMap((r) => r.tagIds ?? []),
    ),
    findUsersByIds(rows.map((r) => r.createdBy)),
  ]);
  const thumbKeys = new Map(
    versions
      .filter((v) => AVAILABLE.includes(v.processingState) && v.previewKeys?.thumbnail)
      .map((v) => [v._id, v.previewKeys!.thumbnail!]),
  );
  const ttl = cfg.get('CFG-31').downloadSec;
  return Promise.all(
    rows.map(async (r) => {
      const thumbKey = r.currentVersionId ? thumbKeys.get(r.currentVersionId) : undefined;
      return {
        id: r._id,
        projectId: r.projectId,
        folderId: r.folderId ?? null,
        name: r.name,
        fileKind: r.fileKind,
        tags: (r.tagIds ?? [])
          .filter((id) => tags.has(id))
          .map((id) => ({ id, name: tags.get(id)! }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        latestVersion: {
          id: r.latestVersionId ?? null,
          number: r.latestVersionNumber,
          label: `V${r.latestVersionNumber}`,
          processingState: r.latestProcessingState,
        },
        currentVersionId: r.currentVersionId ?? null,
        thumbnailUrl: thumbKey ? await presignGetObject(thumbKey, ttl) : null,
        reviewState: r.currentVersionId ? (r.reviewState ?? 'not_in_review') : null,
        comments: { total: 0, open: 0 },
        uploadedBy: { id: r.createdBy, name: displayName(users.get(r.createdBy)) },
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        rev: r.rev ?? 0,
      };
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// P-24 Browse and search
// ---------------------------------------------------------------------------------------------

type Sort = 'newest' | 'oldest' | 'name' | 'updated';

const SORTS: Record<Sort, { field: 'createdAt' | 'updatedAt' | 'nameKey'; dir: 1 | -1 }> = {
  newest: { field: 'createdAt', dir: -1 },
  oldest: { field: 'createdAt', dir: 1 },
  name: { field: 'nameKey', dir: 1 },
  updated: { field: 'updatedAt', dir: -1 },
};

export interface ListAssetsInput {
  workspaceId: string;
  projectId: string;
  q?: string | undefined;
  folderId?: string | undefined;
  tagIds?: string[] | undefined;
  kind?: FileKind[] | undefined;
  processingState?: ProcessingState[] | undefined;
  reviewState?: ReviewState[] | undefined;
  uploadedBy?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  sort: Sort;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export interface AssetPage extends Page<AssetCard> {
  /** AL-01 when the project has no assets at all, AL-02 when only the filters exclude them. */
  empty: 'AL-01' | 'AL-02' | null;
}

export async function listAssets(input: ListAssetsInput): Promise<AssetPage> {
  // Project Active or Archived (P-24 preconditions); in Trash → 404.
  await requireReadableProject(input.workspaceId, input.projectId);
  const limit = pageSize(input.limit);
  const base = { workspaceId: input.workspaceId, projectId: input.projectId, state: 'active' as const };
  const and: Record<string, unknown>[] = [];
  const filter: Record<string, unknown> = { ...base };

  if (input.folderId) filter.folderId = input.folderId === 'root' ? null : input.folderId;
  if (input.tagIds?.length) filter.tagIds = { $in: input.tagIds };
  if (input.kind?.length) filter.fileKind = { $in: input.kind };
  if (input.processingState?.length) filter.latestProcessingState = { $in: input.processingState };
  // AC-24.1: by the current version's review state.
  if (input.reviewState?.length) {
    filter.reviewState = { $in: input.reviewState };
    filter.currentVersionId = { $ne: null };
  }
  if (input.uploadedBy) filter.createdBy = input.uploadedBy;
  if (input.from || input.to) {
    filter.createdAt = {
      ...(input.from ? { $gte: input.from } : {}),
      ...(input.to ? { $lte: input.to } : {}),
    };
  }

  if (input.q) {
    const minChars = cfg.get('CFG-20');
    if (input.q.length < minChars) {
      throw new AppError({
        status: 400,
        code: 'VALIDATION_FAILED',
        messageId: 'GEN-09',
        params: { n: 1 },
        fields: [{ field: 'q', messageId: 'FD-32', params: { n: minChars } }],
      });
    }
    // Asset name, original file names, tag names, headline and utm_campaign (P-24 step 3).
    const pattern = containsRegex(input.q);
    const tagIds = await findTagIdsMatching(input.workspaceId, pattern);
    and.push({
      $or: [
        { name: pattern },
        { fileNames: pattern },
        { 'details.headline': pattern },
        { 'utm.utm_campaign': pattern },
        ...(tagIds.length ? [{ tagIds: { $in: tagIds } }] : []),
      ],
    });
  }

  const sort = SORTS[input.sort];
  const cursor = decodeCursor(input.cursor);
  if (cursor) {
    const value = sort.field === 'nameKey' ? cursor.value : new Date(cursor.value);
    const op = sort.dir === 1 ? '$gt' : '$lt';
    and.push({ $or: [{ [sort.field]: { [op]: value } }, { [sort.field]: value, _id: { [op]: cursor.id } }] });
  }
  if (and.length) filter.$and = and;

  const rows = (await Asset.find(filter)
    .sort({ [sort.field]: sort.dir, _id: sort.dir })
    .limit(limit + 1)
    .lean()) as AssetDoc[];
  const pageRows = rows.slice(0, limit);
  const last = pageRows.at(-1);

  let empty: AssetPage['empty'] = null;
  if (pageRows.length === 0 && !cursor) {
    empty = (await Asset.exists(base)) ? 'AL-02' : 'AL-01';
  }
  return {
    items: await toCards(pageRows),
    nextCursor: rows.length > limit && last ? encodeCursor(last[sort.field], last._id) : null,
    empty,
  };
}

// ---------------------------------------------------------------------------------------------
// P-24 step 7: the Asset page
// ---------------------------------------------------------------------------------------------

export interface VersionSummary {
  id: string;
  number: number;
  label: string;
  fileName: string;
  fileType: string;
  sizeBytes: number;
  processingState: ProcessingState;
  reviewState: ReviewState;
  isCurrent: boolean;
  /** Superseded badge (§4.7): a higher version is current. */
  isSuperseded: boolean;
  uploadedBy: { id: string; name: string };
  createdAt: Date;
}

interface Notice {
  messageId: MessageId;
  message: string;
  params: MessageParams;
}

export interface AssetDetail {
  asset: AssetCard & { readOnly: boolean };
  versions: VersionSummary[];
  /** The version shown first: the current one, or the newest while none is Available yet. */
  shown: VersionView | null;
  /** VR-07 while the newest version is Blocked or Scan failed and an older one is still current. */
  versionNotice: Notice | null;
  /** Upload new version (P-41): refused with VR-01 once the asset has CFG-37 versions. */
  newVersion: { allowed: boolean; maxVersions: number; notice: Notice | null };
}

const notice = (messageId: MessageId, params: MessageParams): Notice => ({
  messageId,
  message: formatMessage(messageId, params),
  params,
});

/** P-41 step 9: why a new version couldn't be used, in the words of §4.6. */
const UNUSABLE_REASONS: Partial<Record<ProcessingState, string>> = {
  blocked: 'blocked: file failed the security check',
  scan_failed: "security check couldn't finish",
};

/** Active asset whose project isn't in Trash; anything else is 404 (GEN-07). */
async function loadActiveAsset(workspaceId: string, assetId: string, options: { writable?: boolean } = {}) {
  const asset = (await Asset.findOne({
    workspaceId,
    _id: assetId,
    state: 'active',
  }).lean()) as AssetDoc | null;
  if (!asset) throw notFound('ASSET_NOT_FOUND');
  const project = options.writable
    ? await requireWritableProject(workspaceId, asset.projectId)
    : await requireReadableProject(workspaceId, asset.projectId);
  return { asset, project };
}

export async function getAssetDetail(workspaceId: string, assetId: string): Promise<AssetDetail> {
  const { asset, project } = await loadActiveAsset(workspaceId, assetId);
  const versions = await AssetVersion.find({ workspaceId, assetId }).sort({ number: -1 }).lean();
  const users = await findUsersByIds(versions.map((v) => v.uploadedBy));
  const [card] = await toCards([asset]);
  const shownId = asset.currentVersionId ?? asset.latestVersionId;
  const current = versions.find((v) => v._id === asset.currentVersionId) ?? null;
  const newest = versions[0];
  const reason = newest ? UNUSABLE_REASONS[newest.processingState] : undefined;
  const maxVersions = cfg.get('CFG-37');
  const allowed = versions.length < maxVersions;
  return {
    asset: { ...card!, readOnly: project.state === 'archived' },
    versions: versions.map((v) => ({
      id: v._id,
      number: v.number,
      label: `V${v.number}`,
      fileName: v.fileName,
      fileType: v.fileType,
      sizeBytes: v.sizeBytes,
      processingState: v.processingState,
      reviewState: v.reviewState,
      isCurrent: v._id === asset.currentVersionId,
      isSuperseded: Boolean(current && v.number < current.number),
      uploadedBy: { id: v.uploadedBy, name: displayName(users.get(v.uploadedBy)) },
      createdAt: v.createdAt,
    })),
    shown: shownId ? await getVersionView(workspaceId, assetId, shownId) : null,
    versionNotice:
      newest && reason && current && newest.number > current.number
        ? notice('VR-07', { n: newest.number, asset: asset.name, reason, m: current.number })
        : null,
    newVersion: {
      allowed,
      maxVersions,
      notice: allowed ? null : notice('VR-01', { max: maxVersions }),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// P-24 step 8: download
// ---------------------------------------------------------------------------------------------

export async function createDownloadUrl(input: {
  workspaceId: string;
  assetId: string;
  versionId: string;
  actor: AuditActor;
}): Promise<{ url: string; fileName: string; sizeBytes: number; expiresAt: Date }> {
  await loadActiveAsset(input.workspaceId, input.assetId);
  const version = await AssetVersion.findOne({
    workspaceId: input.workspaceId,
    assetId: input.assetId,
    _id: input.versionId,
  }).lean();
  if (!version) throw notFound('VERSION_NOT_FOUND');
  if (!AVAILABLE.includes(version.processingState)) {
    throw new AppError({ status: 409, code: 'NOT_DOWNLOADABLE', messageId: 'AL-03' });
  }
  const ttl = cfg.get('CFG-31').downloadSec;
  // BR-24.2: the original file name, safely encoded, as an attachment.
  const url = await presignGetObject(version.storageKey, ttl, { downloadName: version.fileName });
  await recordAudit(input.actor, {
    action: 'ASSET_DOWNLOADED',
    workspaceId: input.workspaceId,
    entityType: 'asset_version',
    entityId: version._id,
    metadata: { assetId: input.assetId, fileName: version.fileName, version: version.number },
  });
  return {
    url,
    fileName: version.fileName,
    sizeBytes: version.sizeBytes,
    expiresAt: new Date(Date.now() + ttl * 1000),
  };
}

// ---------------------------------------------------------------------------------------------
// P-27 Organise: rename, move, tag
// ---------------------------------------------------------------------------------------------

export async function renameAsset(input: {
  workspaceId: string;
  assetId: string;
  rev: number;
  name: string;
  actor: AuditActor;
}): Promise<AssetCard> {
  const { asset } = await loadActiveAsset(input.workspaceId, input.assetId, { writable: true });
  if (asset.name === input.name) return (await toCards([asset]))[0]!;

  const updated = await withTransaction(async (session) => {
    // G-10: only if nobody saved since this user loaded the asset.
    const row = (await Asset.findOneAndUpdate(
      { workspaceId: input.workspaceId, _id: asset._id, state: 'active', rev: input.rev },
      { $set: { name: input.name, nameKey: assetNameKey(input.name) } },
      { returnDocument: 'after', session },
    ).lean()) as AssetDoc | null;
    if (!row) throw revisionConflict({ name: 'Someone', time: formatIstDateTime(asset.updatedAt) });
    await recordAudit(
      input.actor,
      {
        action: 'ASSET_DETAILS_UPDATED',
        workspaceId: input.workspaceId,
        entityType: 'asset',
        entityId: asset._id,
        metadata: { changes: { name: { from: asset.name, to: input.name } } },
      },
      session,
    );
    return row;
  });
  return (await toCards([updated]))[0]!;
}

/** The project's Active assets with these IDs; any other ID → 404 (BR-24.1, BR-27.1). */
async function loadProjectAssets(
  workspaceId: string,
  projectId: string,
  assetIds: string[],
  session?: ClientSession,
): Promise<AssetDoc[]> {
  const ids = [...new Set(assetIds)];
  const rows = (await Asset.find({ workspaceId, projectId, state: 'active', _id: { $in: ids } })
    .session(session ?? null)
    .lean()) as AssetDoc[];
  if (rows.length !== ids.length) throw notFound('ASSET_NOT_FOUND');
  return rows;
}

export async function moveAssets(input: {
  workspaceId: string;
  projectId: string;
  assetIds: string[];
  folderId: string | null;
  actor: AuditActor;
}): Promise<{ moved: number; folderName: string }> {
  const project = await requireWritableProject(input.workspaceId, input.projectId);
  let folderName = project.name;
  if (input.folderId) {
    // BR-27.1: only folders of the same project; another project's folder is "not found".
    const folder = await findProjectFolder(input.workspaceId, input.projectId, input.folderId);
    if (!folder) throw notFound('FOLDER_NOT_FOUND');
    folderName = folder.name;
  }

  const moved = await withTransaction(async (session) => {
    const assets = await loadProjectAssets(input.workspaceId, input.projectId, input.assetIds, session);
    const changing = assets.filter((a) => (a.folderId ?? null) !== input.folderId);
    if (changing.length === 0) return 0;
    await Asset.updateMany(
      { workspaceId: input.workspaceId, _id: { $in: changing.map((a) => a._id) } },
      { $set: { folderId: input.folderId } },
      { session },
    );
    for (const asset of changing) {
      await recordAudit(
        input.actor,
        {
          action: 'ASSET_MOVED',
          workspaceId: input.workspaceId,
          entityType: 'asset',
          entityId: asset._id,
          metadata: { name: asset.name, fromFolderId: asset.folderId ?? null, toFolderId: input.folderId },
        },
        session,
      );
    }
    return changing.length;
  });
  return { moved, folderName };
}

export interface TagResult {
  updated: number;
  /** Assets left unchanged because they would pass CFG-22 tags (FD-25). */
  skipped: { id: string; name: string }[];
  maxTags: number;
}

export async function tagAssets(input: {
  workspaceId: string;
  projectId: string;
  userId: string;
  assetIds: string[];
  add: string[];
  remove: string[];
  actor: AuditActor;
}): Promise<TagResult> {
  await requireWritableProject(input.workspaceId, input.projectId);
  // Fail fast on unknown assets before creating any new tag.
  await loadProjectAssets(input.workspaceId, input.projectId, input.assetIds);
  const maxTags = cfg.get('CFG-22');
  const addIds = await findOrCreateTags(input.workspaceId, input.userId, input.add);
  const removeIds = new Set(await findTagIdsByNames(input.workspaceId, input.remove));

  return withTransaction(async (session) => {
    const assets = await loadProjectAssets(input.workspaceId, input.projectId, input.assetIds, session);
    const skipped: TagResult['skipped'] = [];
    let updated = 0;
    for (const asset of assets) {
      const before = asset.tagIds ?? [];
      const next = [...new Set([...before.filter((id) => !removeIds.has(id)), ...addIds])];
      if (next.length > maxTags && next.length > before.length) {
        skipped.push({ id: asset._id, name: asset.name });
        continue;
      }
      const added = next.filter((id) => !before.includes(id));
      const removed = before.filter((id) => !next.includes(id));
      if (added.length === 0 && removed.length === 0) continue;
      await Asset.updateOne(
        { workspaceId: input.workspaceId, _id: asset._id },
        { $set: { tagIds: next } },
        { session },
      );
      await recordAudit(
        input.actor,
        {
          action: 'ASSET_TAGGED',
          workspaceId: input.workspaceId,
          entityType: 'asset',
          entityId: asset._id,
          metadata: { name: asset.name, added, removed },
        },
        session,
      );
      updated += 1;
    }
    return { updated, skipped, maxTags };
  });
}
// File: src/modules/uploads/upload.service.ts

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { notFound } from '../../errors/http-errors.js';
import { contentMatchesExtension, extensionOf, mimeTypeFor } from '../../lib/file-type.js';
import { logger } from '../../lib/logger.js';
import { maxScannableBytes } from '../../lib/scanner/index.js';
import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  deleteObject,
  headObject,
  listUploadedParts,
  presignUploadPart,
  readHead,
} from '../../lib/storage/index.js';
import { FILE_KIND_LABELS, fileKindOf, type PlanCode, type Role } from '../../shared/enums/index.js';
import { formatBytes } from '../../utils/bytes.js';
import { newId, newToken } from '../../utils/id.js';
import {
  assetNameFromFile,
  createAssetWithFirstVersion,
  createNextVersion,
  getAssetBrief,
  getNewVersionTarget,
  getVersionSummary,
  type CreatedAsset,
} from '../assets/asset.service.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { folderExistsInProject } from '../folders/folder.service.js';
import { enqueueOutbox } from '../outbox/outbox.service.js';
import { requireWritableProject } from '../projects/project.service.js';
import {
  commitStorage,
  releaseStorage,
  reserveStorage,
  getStorageUsage,
} from '../workspaces/workspace.service.js';

import { UploadSession, type UploadSessionDoc } from './upload-session.model.js';

/**
 * Uploads (P-21). The browser sends file bytes straight to storage in CFG-27 parts using
 * presigned addresses; the API only starts, tracks and completes sessions (NFR-03).
 *
 * Every session reserves its file's size first (BR-21.1), and every way a session ends
 * (complete, cancel, expiry, failed checks) moves or releases that reservation exactly once.
 */

const OPEN_STATES = ['started', 'uploading'] as const;
const MAX_FILE_NAME = 200;

interface WorkspaceRef {
  id: string;
  planCode: PlanCode;
}

export interface PartUrl {
  partNumber: number;
  url: string;
}

export interface UploadSessionView {
  sessionId: string;
  assetId: string;
  fileName: string;
  sizeBytes: number;
  fileLastModified: number | null;
  state: UploadSessionDoc['state'];
  partSize: number;
  partCount: number;
  expiresAt: Date;
}

const toView = (s: UploadSessionDoc): UploadSessionView => ({
  sessionId: s._id,
  assetId: s.assetId,
  fileName: s.fileName,
  sizeBytes: s.sizeBytes,
  fileLastModified: s.fileLastModified ?? null,
  state: s.state,
  partSize: s.partSize,
  partCount: s.partCount,
  expiresAt: s.expiresAt,
});

function allowedExtensions(): string[] {
  const types = cfg.get('CFG-24');
  return [...types.withPreview, ...types.withoutPreview];
}

const typeList = () =>
  allowedExtensions()
    .map((t) => t.toUpperCase())
    .join(', ');

function fieldError(
  messageId: 'FD-17' | 'FD-18' | 'FD-19' | 'FD-20',
  params: Record<string, string | number>,
): AppError {
  return new AppError({
    status: 422,
    code: 'FILE_NOT_ALLOWED',
    messageId,
    field: 'file',
    params,
  });
}

const versionLimitError = (max: number) =>
  new AppError({ status: 409, code: 'VERSION_LIMIT', messageId: 'VR-01', params: { max } });

async function presignParts(key: string, uploadId: string, partNumbers: number[]): Promise<PartUrl[]> {
  const ttl = cfg.get('CFG-31').uploadPartSec;
  return Promise.all(
    partNumbers.map(async (partNumber) => ({
      partNumber,
      url: await presignUploadPart(key, uploadId, partNumber, ttl),
    })),
  );
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

/** Ends a session that won't complete: deletes parts/object, releases the reservation once. */
async function endSession(
  session: UploadSessionDoc,
  state: 'aborted' | 'expired',
  reason: string,
  options: { deleteObject?: boolean } = {},
): Promise<boolean> {
  const ended = await UploadSession.findOneAndUpdate(
    {
      workspaceId: session.workspaceId,
      _id: session._id,
      state: { $in: ['started', 'uploading', 'completing'] },
    },
    { $set: { state, endReason: reason } },
  ).lean();
  if (!ended) return false;
  await abortMultipartUpload(session.storageKey, session.storageUploadId);
  if (options.deleteObject) await deleteObject(session.storageKey);
  await releaseStorage(session.workspaceId, session.reservedBytes);
  return true;
}

// ---------------------------------------------------------------------------------------------
// Start (P-21 steps 3–4)
// ---------------------------------------------------------------------------------------------

export async function startUpload(input: {
  workspace: WorkspaceRef;
  userId: string;
  projectId?: string | undefined;
  folderId?: string | null | undefined;
  /** P-41: a new version of this asset. */
  assetId?: string | undefined;
  confirmKindChange?: boolean | undefined;
  notifyReviewers?: boolean | undefined;
  fileName: string;
  sizeBytes: number;
  fileLastModified?: number | undefined;
}): Promise<{ session: UploadSessionView; parts: PartUrl[] }> {
  const { workspace, fileName, sizeBytes } = input;

  // P-41: a new version goes to the asset's own project; folder and project in the body are ignored.
  const target = input.assetId ? await getNewVersionTarget(workspace.id, input.assetId) : null;
  if (input.assetId && !target) throw notFound('ASSET_NOT_FOUND');
  const projectId = target ? target.asset.projectId : input.projectId!;
  const folderId = target ? target.asset.folderId : (input.folderId ?? null);
  await requireWritableProject(workspace.id, projectId);
  if (!target && folderId && !(await folderExistsInProject(workspace.id, projectId, folderId))) {
    throw notFound('FOLDER_NOT_FOUND');
  }

  // File rules (FF-11) — checked again here even though the browser checked them first.
  if (fileName.length > MAX_FILE_NAME) throw fieldError('FD-20', { fileName: `${fileName.slice(0, 40)}…` });
  const extension = extensionOf(fileName);
  if (!allowedExtensions().includes(extension)) throw fieldError('FD-17', { fileName, typeList: typeList() });
  if (sizeBytes <= 0) throw fieldError('FD-19', { fileName });
  const plan = cfg.get('CFG-60')[workspace.planCode];
  // Plan limit, hard limit, and what the malware scanner can check for this type.
  const maxFile = Math.min(plan.maxFileBytes, cfg.get('CFG-25'), maxScannableBytes(extension));
  if (sizeBytes > maxFile) {
    throw fieldError('FD-18', { fileName, size: formatBytes(sizeBytes), max: formatBytes(maxFile) });
  }

  if (target) {
    // VR-01: checked here and again, atomically, when the upload completes.
    const maxVersions = cfg.get('CFG-37');
    if (target.versionCount >= maxVersions) throw versionLimitError(maxVersions);
    // VR-02: a different kind of file needs the user's confirmation first (P-41 step 2).
    const newKind = fileKindOf(extension);
    if (newKind !== target.currentKind && !input.confirmKindChange) {
      throw new AppError({
        status: 409,
        code: 'VERSION_KIND_CHANGE',
        messageId: 'VR-02',
        params: { newKind: FILE_KIND_LABELS[newKind], oldKind: FILE_KIND_LABELS[target.currentKind] },
      });
    }
  }

  // One session per file; CFG-26 files at a time per person.
  const maxFiles = cfg.get('CFG-26');
  const open = await UploadSession.countDocuments({
    workspaceId: workspace.id,
    createdBy: input.userId,
    state: { $in: OPEN_STATES },
    expiresAt: { $gt: new Date() },
  });
  if (open >= maxFiles) {
    throw new AppError({
      status: 429,
      code: 'TOO_MANY_UPLOADS',
      messageId: 'UP-02',
      params: { max: maxFiles, n: 1 },
    });
  }

  // Reserve storage atomically (BR-21.1, AC-21.3).
  const usage = await getStorageUsage(workspace.id, workspace.planCode);
  if (!(await reserveStorage(workspace.id, sizeBytes, usage.limitBytes))) {
    const latest = await getStorageUsage(workspace.id, workspace.planCode);
    const free = Math.max(0, latest.limitBytes - latest.usedBytes - latest.reservedBytes);
    throw new AppError({
      status: 422,
      code: 'STORAGE_FULL',
      messageId: 'UP-03',
      params: { needed: formatBytes(sizeBytes), free: formatBytes(free), plan: plan.label },
    });
  }

  const assetId = target ? target.asset.id : newId('ast');
  // BR-21.4: the key never contains the user's file name. A new version gets its own key, so
  // earlier files are never overwritten (BR-41.1); its number is only known at completion.
  const storageKey = target
    ? `ws/${workspace.id}/assets/${assetId}/v/${newToken(16)}`
    : `ws/${workspace.id}/assets/${assetId}/v1/${newToken(16)}`;
  const partSize = cfg.get('CFG-27');
  const partCount = Math.ceil(sizeBytes / partSize);
  const contentType = mimeTypeFor(extension);

  try {
    const uploadId = await createMultipartUpload(storageKey, contentType);
    const created = await UploadSession.create({
      workspaceId: workspace.id,
      projectId,
      folderId,
      assetId,
      isNewVersion: Boolean(target),
      versionNumber: target ? target.versionCount + 1 : 1,
      notifyReviewers: target ? input.notifyReviewers !== false : false,
      fileName,
      extension,
      contentType,
      sizeBytes,
      fileLastModified: input.fileLastModified ?? null,
      storageKey,
      storageUploadId: uploadId,
      partSize,
      partCount,
      reservedBytes: sizeBytes,
      expiresAt: new Date(Date.now() + cfg.get('CFG-30') * 1000),
      createdBy: input.userId,
    });
    const parts = await presignParts(storageKey, uploadId, range(partCount));
    return { session: toView(created.toObject()), parts };
  } catch (error) {
    // Provider error when starting: nothing stays reserved (P-21 failure table, GEN-99).
    await releaseStorage(workspace.id, sizeBytes);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Resume support (UP-08), new part addresses, status
// ---------------------------------------------------------------------------------------------

async function loadOwnSession(
  workspaceId: string,
  sessionId: string,
  userId: string,
): Promise<UploadSessionDoc> {
  const session = await UploadSession.findOne({ workspaceId, _id: sessionId, createdBy: userId }).lean();
  if (!session) throw notFound('UPLOAD_NOT_FOUND');
  return session;
}

function expiredError(session: UploadSessionDoc): AppError {
  return new AppError({
    status: 410,
    code: 'UPLOAD_EXPIRED',
    messageId: 'UP-10',
    params: { fileName: session.fileName, hours: Math.round(cfg.get('CFG-30') / 3600) },
  });
}

/** Unfinished uploads by this person, so a refreshed page can offer to resume them (UP-08). */
export async function listOpenUploads(workspaceId: string, userId: string): Promise<UploadSessionView[]> {
  const rows = await UploadSession.find({
    workspaceId,
    createdBy: userId,
    state: { $in: OPEN_STATES },
    expiresAt: { $gt: new Date() },
  })
    .sort({ createdAt: 1 })
    .lean();
  return rows.map(toView);
}

/** Session status plus the parts already in storage: the browser sends only the rest (AC-21.2). */
export async function getUploadStatus(workspaceId: string, sessionId: string, userId: string) {
  const session = await loadOwnSession(workspaceId, sessionId, userId);
  const uploadedParts =
    session.state === 'started' || session.state === 'uploading'
      ? (await listUploadedParts(session.storageKey, session.storageUploadId)).map((p) => p.partNumber)
      : [];
  return { session: toView(session), uploadedParts };
}

/** Fresh part addresses (they expire after CFG-31). Defaults to every part not yet uploaded. */
export async function renewPartUrls(
  workspaceId: string,
  sessionId: string,
  userId: string,
  partNumbers?: number[],
): Promise<{ parts: PartUrl[]; uploadedParts: number[] }> {
  const session = await loadOwnSession(workspaceId, sessionId, userId);
  if (session.state === 'expired' || session.expiresAt <= new Date()) throw expiredError(session);
  if (!(OPEN_STATES as readonly string[]).includes(session.state)) {
    throw new AppError({ status: 409, code: 'UPLOAD_NOT_OPEN', messageId: 'GEN-01' });
  }
  const uploaded = (await listUploadedParts(session.storageKey, session.storageUploadId)).map(
    (p) => p.partNumber,
  );
  const wanted = (partNumbers ?? range(session.partCount).filter((n) => !uploaded.includes(n))).filter(
    (n) => n >= 1 && n <= session.partCount,
  );
  await UploadSession.updateOne(
    { workspaceId, _id: session._id, state: 'started' },
    { $set: { state: 'uploading' } },
  );
  return {
    parts: await presignParts(session.storageKey, session.storageUploadId, wanted),
    uploadedParts: uploaded,
  };
}

// ---------------------------------------------------------------------------------------------
// Complete (P-21 steps 7–9)
// ---------------------------------------------------------------------------------------------

export interface CompletedUpload extends CreatedAsset {
  /** True for a new version of an existing asset (P-41): the toast is VR-04. */
  isNewVersion: boolean;
  /** UP-14 when storage passes CFG-64 (shown to Owner and Admins). */
  storageNotice: { percent: number; limit: string } | null;
}

export async function completeUpload(input: {
  workspace: WorkspaceRef;
  sessionId: string;
  userId: string;
  role: Role;
  actor: AuditActor;
}): Promise<CompletedUpload> {
  const session = await loadOwnSession(input.workspace.id, input.sessionId, input.userId);

  // Idempotent: completing twice returns the same asset, never a second one (P-21).
  if (session.state === 'completed') return resultOf(session, null);
  if (session.state === 'aborted' || session.state === 'expired' || session.expiresAt <= new Date()) {
    throw expiredError(session);
  }
  const claimed = await UploadSession.findOneAndUpdate(
    { workspaceId: session.workspaceId, _id: session._id, state: { $in: OPEN_STATES } },
    { $set: { state: 'completing' } },
  ).lean();
  if (!claimed) {
    const latest = await UploadSession.findOne({ workspaceId: session.workspaceId, _id: session._id }).lean();
    if (latest?.state === 'completed') return resultOf(latest, null);
    throw new AppError({ status: 409, code: 'UPLOAD_COMPLETING', messageId: 'GEN-01' });
  }

  // Project archived or trashed meanwhile: refuse and clean up (UP-12).
  try {
    await requireWritableProject(session.workspaceId, session.projectId);
  } catch (error) {
    await endSession(session, 'aborted', 'project_unavailable');
    throw new AppError({
      status: (error as AppError).status === 404 ? 404 : 409,
      code: 'UPLOAD_PROJECT_UNAVAILABLE',
      messageId: 'UP-12',
      params: { fileName: session.fileName },
    });
  }

  // Use the parts storage actually has, not what the browser claims.
  const stored = await listUploadedParts(session.storageKey, session.storageUploadId);
  const have = new Set(stored.map((p) => p.partNumber));
  const missing = range(session.partCount).filter((n) => !have.has(n));
  if (missing.length > 0) {
    await UploadSession.updateOne(
      { workspaceId: session.workspaceId, _id: session._id },
      { $set: { state: 'uploading' } },
    );
    throw new AppError({
      status: 409,
      code: 'UPLOAD_PARTS_MISSING',
      messageId: 'UP-06',
      params: { fileName: session.fileName, missingParts: missing.slice(0, 50).join(',') },
    });
  }

  const etag = await completeMultipartUpload(
    session.storageKey,
    session.storageUploadId,
    stored.sort((a, b) => a.partNumber - b.partNumber),
  );

  // Size check (UP-16) and real-type check (FD-17, AC-21.4).
  const head = await headObject(session.storageKey);
  if (!head || head.size !== session.sizeBytes) {
    await endSession(session, 'aborted', 'size_mismatch', { deleteObject: true });
    throw new AppError({
      status: 422,
      code: 'UPLOAD_INCOMPLETE',
      messageId: 'UP-16',
      params: { fileName: session.fileName },
    });
  }
  const firstBytes = await readHead(session.storageKey);
  if (!contentMatchesExtension(session.extension, firstBytes)) {
    await endSession(session, 'aborted', 'type_mismatch', { deleteObject: true });
    throw fieldError('FD-17', { fileName: session.fileName, typeList: typeList() });
  }

  const outcome = await withTransaction(async (tx) => {
    const next = session.isNewVersion
      ? await createNextVersion(
          {
            workspaceId: session.workspaceId,
            projectId: session.projectId,
            assetId: session.assetId,
            fileName: session.fileName,
            fileType: session.extension,
            contentType: session.contentType,
            sizeBytes: session.sizeBytes,
            storageKey: session.storageKey,
            storageETag: etag ?? head.etag ?? null,
            uploadedBy: session.createdBy,
            notifyReviewers: session.notifyReviewers ?? false,
          },
          cfg.get('CFG-37'),
          tx,
        )
      : null;
    if (next && !next.ok) return { failed: next.reason, result: null };
    const created = next?.ok
      ? next.created
      : await createAssetWithFirstVersion(
          {
            workspaceId: session.workspaceId,
            projectId: session.projectId,
            folderId: session.folderId ?? null,
            assetId: session.assetId,
            fileName: session.fileName,
            fileType: session.extension,
            contentType: session.contentType,
            sizeBytes: session.sizeBytes,
            storageKey: session.storageKey,
            storageETag: etag ?? head.etag ?? null,
            uploadedBy: session.createdBy,
          },
          tx,
        );
    const usage = await commitStorage(session.workspaceId, session.reservedBytes, tx);
    const done = await UploadSession.updateOne(
      { workspaceId: session.workspaceId, _id: session._id, state: 'completing' },
      { $set: { state: 'completed', completedAt: new Date(), resultVersionId: created.version.id } },
      { session: tx },
    );
    if (done.modifiedCount !== 1)
      throw new AppError({ status: 409, code: 'UPLOAD_COMPLETING', messageId: 'GEN-01' });
    await recordAudit(
      input.actor,
      {
        action: session.isNewVersion ? 'VERSION_UPLOADED' : 'ASSET_UPLOADED',
        workspaceId: session.workspaceId,
        entityType: 'asset',
        entityId: created.asset.id,
        metadata: {
          versionId: created.version.id,
          number: created.version.number,
          fileName: session.fileName,
          sizeBytes: session.sizeBytes,
          fileType: session.extension,
        },
      },
      tx,
    );
    await enqueueOutbox(
      'asset.scan',
      { workspaceId: session.workspaceId, assetId: created.asset.id, versionId: created.version.id },
      { session: tx, workspaceId: session.workspaceId },
    );
    return { failed: null, result: { created, usage } };
  });

  if (!outcome.result) {
    // The asset went to Trash, or the limit was reached by uploads that finished first.
    await endSession(session, 'aborted', outcome.failed ?? 'asset_unavailable', { deleteObject: true });
    if (outcome.failed === 'version_limit') throw versionLimitError(cfg.get('CFG-37'));
    throw notFound('ASSET_NOT_FOUND');
  }
  const result = outcome.result;
  const percent = Math.floor((result.usage.usedBytes / result.usage.limitBytes) * 100);
  const showNotice = percent >= cfg.get('CFG-64') && (input.role === 'owner' || input.role === 'admin');
  return {
    ...result.created,
    isNewVersion: session.isNewVersion,
    storageNotice: showNotice ? { percent, limit: formatBytes(result.usage.limitBytes) } : null,
  };
}

async function resultOf(
  session: UploadSessionDoc,
  storageNotice: CompletedUpload['storageNotice'],
): Promise<CompletedUpload> {
  const version = session.resultVersionId
    ? await getVersionSummary(session.workspaceId, session.resultVersionId)
    : null;
  if (!version) throw notFound('UPLOAD_NOT_FOUND');
  const asset = session.isNewVersion
    ? await getAssetBrief(session.workspaceId, session.assetId)
    : {
        id: session.assetId,
        name: assetNameFromFile(session.fileName),
        projectId: session.projectId,
        folderId: session.folderId ?? null,
      };
  if (!asset) throw notFound('ASSET_NOT_FOUND');
  return { asset, version, isNewVersion: session.isNewVersion, storageNotice };
}

// ---------------------------------------------------------------------------------------------
// Cancel (UP-13) and expiry (BR-21.6)
// ---------------------------------------------------------------------------------------------

export async function cancelUpload(workspaceId: string, sessionId: string, userId: string): Promise<void> {
  const session = await loadOwnSession(workspaceId, sessionId, userId);
  if (session.state === 'completed') {
    throw new AppError({ status: 409, code: 'UPLOAD_ALREADY_COMPLETED', messageId: 'GEN-01' });
  }
  await endSession(session, 'aborted', 'cancelled');
}

/** Clean-up job: expires sessions older than CFG-30 and releases their reservations. */
export async function expireStaleUploads(now = new Date()): Promise<number> {
  const stale = await UploadSession.find({
    state: { $in: ['started', 'uploading', 'completing'] },
    expiresAt: { $lte: now },
  })
    .setOptions({ skipTenantCheck: true })
    .limit(500)
    .lean();
  let expired = 0;
  for (const session of stale) {
    try {
      if (await endSession(session, 'expired', 'expired')) expired += 1;
    } catch (error) {
      logger.error({ err: error, sessionId: session._id }, 'Could not expire upload session');
    }
  }
  return expired;
}
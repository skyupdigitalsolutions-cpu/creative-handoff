// File: src/modules/assets/processing.service.ts

import type { ClientSession } from 'mongoose';

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { forbidden, notFound } from '../../errors/http-errors.js';
import { logger } from '../../lib/logger.js';
import { MediaUnreadableError } from '../../lib/media/errors.js';
import { makeImageDerivatives, makeStillDerivatives } from '../../lib/media/image.js';
import { renderPdfFirstPage } from '../../lib/media/pdf.js';
import { posterFrame, probeVideo, type VideoDetails } from '../../lib/media/video.js';
import { scanStoredObject, ScannerUnavailableError } from '../../lib/scanner/index.js';
import {
  deleteFromQuarantine,
  deleteObject,
  existsInQuarantine,
  headObject,
  moveToQuarantine,
  presignGetObject,
  putObject,
  readObject,
} from '../../lib/storage/index.js';
import type { PermissionScope } from '../../permissions/matrix.js';
import {
  enqueueVersionJob,
  isActiveJobState,
  versionJobState,
  type VersionJobData,
} from '../../queues/version-jobs.js';
import { fileKindOf, type ProcessingState, type ReviewState } from '../../shared/enums/index.js';
import { formatMessage, type MessageId } from '../../shared/messages/index.js';
import { formatBytes } from '../../utils/bytes.js';
import { recordAudit, systemActor, type AuditActor } from '../audit/audit.service.js';
import { listManagerUserIds } from '../members/membership.service.js';
import { isAssetInActiveLink } from '../review-links/review-link-state.service.js';
import { enqueueOutbox } from '../outbox/outbox.service.js';
import {
  findProjectName,
  requireReadableProject,
  requireWritableProject,
} from '../projects/project.service.js';
import { displayName, findUsersByIds } from '../users/user.service.js';
import { adjustStorageUsed, findWorkspaceBrief } from '../workspaces/workspace.service.js';

import { AssetVersion, type AssetVersionDoc } from './asset-version.model.js';
import { Asset } from './asset.model.js';
import { syncCurrentReviewState, syncLatestProcessingState } from './asset.service.js';

/**
 * Scanning and previews (P-22) and retrying them (P-23).
 *
 *   Uploaded → Scanning → Processing → Available / Available, no preview
 *                       ↘ Blocked     ↘ Scan failed
 *
 * Every state change is "forward only" (BR-22.4): it names the states it may start from, so a
 * late or repeated job can never move a version backwards. Jobs are safe to run twice: they
 * overwrite their own previews and skip versions that have already moved on (AC-22.3).
 */

type PreviewKind = 'image' | 'video' | 'pdf';

const PREVIEW_KIND: Record<string, PreviewKind> = {
  jpg: 'image',
  jpeg: 'image',
  png: 'image',
  webp: 'image',
  gif: 'image',
  mp4: 'video',
  mov: 'video',
  webm: 'video',
  pdf: 'pdf',
};

/** Images and PDFs are read into memory to make previews; bigger ones get no preview. */
const MAX_PREVIEW_SOURCE_BYTES = 200 * 1024 * 1024;

const AVAILABLE: ProcessingState[] = ['available', 'available_no_preview'];

export function previewKindFor(extension: string): PreviewKind | null {
  const kind = PREVIEW_KIND[extension];
  return kind && cfg.get('CFG-24').withPreview.includes(extension) ? kind : null;
}

const derivedKey = (storageKey: string, name: 'thumbnail' | 'preview' | 'poster') =>
  `${storageKey}.${name}.webp`;

async function transition(
  version: { workspaceId: string; _id: string },
  from: ProcessingState[],
  set: Record<string, unknown>,
  session?: ClientSession,
): Promise<AssetVersionDoc | null> {
  const row = await AssetVersion.findOneAndUpdate(
    { workspaceId: version.workspaceId, _id: version._id, processingState: { $in: from } },
    { $set: set },
    { returnDocument: 'after', ...(session ? { session } : {}) },
  ).lean();
  // The library shows the newest version's state as a badge and filters by it (P-24).
  if (row && typeof set.processingState === 'string') {
    await syncLatestProcessingState(row, row.processingState, session);
  }
  return row;
}

async function loadVersion(data: VersionJobData): Promise<AssetVersionDoc | null> {
  return AssetVersion.findOne({
    workspaceId: data.workspaceId,
    _id: data.versionId,
    assetId: data.assetId,
  }).lean();
}

/**
 * Section 4.6: the current version is the highest-numbered Available one. A lower number that
 * finishes later never replaces a higher current version (BR-41.2). The previous version keeps
 * its review state and history (Superseded badge, P-41 step 7).
 */
async function updateCurrentVersion(
  workspaceId: string,
  assetId: string,
  session: ClientSession,
): Promise<void> {
  const top = await AssetVersion.findOne({ workspaceId, assetId, processingState: { $in: AVAILABLE } })
    .sort({ number: -1 })
    .select({ _id: 1, number: 1, fileType: 1 })
    .session(session)
    .lean();
  if (!top) return;
  const before = await Asset.findOneAndUpdate(
    { workspaceId, _id: assetId, currentVersionId: { $ne: top._id } },
    // The library's kind filter follows the current version (a new version may be another kind).
    { $set: { currentVersionId: top._id, fileKind: fileKindOf(top.fileType) } },
    { session, returnDocument: 'before' },
  )
    .select({ projectId: 1, currentVersionId: 1 })
    .lean();
  if (!before) return;
  // §4.7: the new current version is In review if the asset is in an Active review link.
  const inLink = await isAssetInActiveLink(workspaceId, before.projectId, assetId, session);
  await syncCurrentReviewState(workspaceId, assetId, top._id, inLink, session);

  const previous = before.currentVersionId
    ? await AssetVersion.findOne({ workspaceId, _id: before.currentVersionId })
        .select({ number: 1 })
        .session(session)
        .lean()
    : null;
  // History (P-42) and, from Week 4, the VR-05 notification to the uploader (NT-10).
  await recordAudit(
    systemActor(),
    {
      action: 'VERSION_BECAME_CURRENT',
      workspaceId,
      entityType: 'asset',
      entityId: assetId,
      metadata: {
        versionId: top._id,
        number: top.number,
        previousVersionId: before.currentVersionId ?? null,
        previousNumber: previous?.number ?? null,
      },
    },
    session,
  );
}

// ---------------------------------------------------------------------------------------------
// Scan job (P-22 steps 1–4)
// ---------------------------------------------------------------------------------------------

export type ScanOutcome = 'clean' | 'blocked' | 'scan_failed' | 'skipped';

export async function runScanJob(data: VersionJobData, options: { final: boolean }): Promise<ScanOutcome> {
  const version = await loadVersion(data);
  if (!version || !['uploaded', 'scanning'].includes(version.processingState)) return 'skipped';
  await transition(version, ['uploaded', 'scanning'], { processingState: 'scanning', processingError: null });

  // After a crash between "move to quarantine" and saving Blocked, the file is only in quarantine.
  let bucket: 'main' | 'quarantine' = 'main';
  if (!(await headObject(version.storageKey))) {
    if (await existsInQuarantine(version.storageKey)) bucket = 'quarantine';
    else return failScan(version, 'file_missing');
  }

  let verdict;
  try {
    verdict = await scanStoredObject({
      key: version.storageKey,
      sizeBytes: version.sizeBytes,
      extension: version.fileType,
      bucket,
    });
  } catch (error) {
    if (!options.final) throw error;
    return failScan(version, error instanceof ScannerUnavailableError ? error.message : 'scan_error');
  }

  switch (verdict.kind) {
    case 'infected':
      return blockVersion(version, verdict.threat);
    case 'too_large':
      return failScan(version, 'too_large_for_scanner');
    case 'encrypted':
      return failScan(version, `encrypted_archive (${verdict.threat})`);
    case 'clean': {
      if (bucket === 'quarantine') return failScan(version, 'inconsistent_quarantine');
      const moved = await transition(version, ['scanning'], { processingState: 'processing' });
      if (moved) await enqueueVersionJob('process', data);
      return 'clean';
    }
  }
}

/**
 * After the last retry (P-22 step 4). Recorded for the history (P-42); a new version that ends
 * here leaves the previous version current (P-41 step 9). Notifications NT-04 / VR-07: Week 4.
 */
async function failScan(version: AssetVersionDoc, reason: string): Promise<ScanOutcome> {
  const failed = await withTransaction(async (session) => {
    const row = await transition(
      version,
      ['uploaded', 'scanning'],
      { processingState: 'scan_failed', processingError: reason.slice(0, 500) },
      session,
    );
    if (!row) return false;
    await recordAudit(
      systemActor(),
      {
        action: 'SCAN_FAILED',
        workspaceId: version.workspaceId,
        entityType: 'asset_version',
        entityId: version._id,
        metadata: {
          assetId: version.assetId,
          versionId: version._id,
          number: version.number,
          fileName: version.fileName,
        },
      },
      session,
    );
    return true;
  });
  if (failed) logger.warn({ versionId: version._id, reason }, 'Malware scan failed');
  return 'scan_failed';
}

/** Used when a scan job ends with an unexpected error on its last attempt. */
export async function finalizeScanFailure(data: VersionJobData, reason: string): Promise<void> {
  const version = await loadVersion(data);
  if (version) await failScan(version, reason);
}

/** P-22 step 3: quarantine, Blocked, free its storage, audit, email uploader + Owner + Admins. */
async function blockVersion(version: AssetVersionDoc, threat: string): Promise<ScanOutcome> {
  const quarantineKey = await moveToQuarantine(version.storageKey);

  const blocked = await withTransaction(async (session) => {
    const row = await transition(
      version,
      ['scanning'],
      {
        processingState: 'blocked',
        threatName: threat,
        blockedAt: new Date(),
        quarantineKey,
        countedBytes: 0,
      },
      session,
    );
    if (!row) return false;
    await adjustStorageUsed(version.workspaceId, -version.countedBytes, session);
    await recordAudit(
      systemActor(),
      {
        action: 'FILE_BLOCKED',
        workspaceId: version.workspaceId,
        entityType: 'asset_version',
        entityId: version._id,
        metadata: {
          assetId: version.assetId,
          versionId: version._id,
          number: version.number,
          fileName: version.fileName,
          threat,
        },
      },
      session,
    );
    await queueBlockedEmails(version, threat, session);
    return true;
  });
  if (blocked) logger.warn({ versionId: version._id, threat }, 'File blocked by malware scan');
  return blocked ? 'blocked' : 'skipped';
}

async function queueBlockedEmails(
  version: AssetVersionDoc,
  threat: string,
  session: ClientSession,
): Promise<void> {
  const [workspace, projectName, managerIds] = await Promise.all([
    findWorkspaceBrief(version.workspaceId),
    findProjectName(version.workspaceId, version.projectId),
    listManagerUserIds(version.workspaceId),
  ]);
  const users = await findUsersByIds([version.uploadedBy, ...managerIds]);
  const uploader = displayName(users.get(version.uploadedBy));
  const text = [
    formatMessage('PC-01', { fileName: version.fileName }),
    '',
    `Workspace: ${workspace?.name ?? '—'}`,
    `Project: ${projectName ?? '—'}`,
    `Uploaded by: ${uploader}`,
    `File size: ${formatBytes(version.sizeBytes)}`,
    `Detected: ${threat}`,
  ].join('\n');

  for (const user of users.values()) {
    if (user.state !== 'active') continue;
    await enqueueOutbox(
      'email.send',
      {
        to: user.email,
        subject: `${version.fileName} was blocked by the security check`,
        text,
        tag: 'file-blocked',
      },
      { session, workspaceId: version.workspaceId },
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Preview job (P-22 steps 5–7)
// ---------------------------------------------------------------------------------------------

export type MediaOutcome = 'available' | 'available_no_preview' | 'skipped';

interface Built {
  files: { name: 'thumbnail' | 'preview' | 'poster'; body: Buffer }[];
  media: Partial<VideoDetails> & { pages?: number | null };
}

async function buildDerivatives(version: AssetVersionDoc, kind: PreviewKind): Promise<Built> {
  const sizes = cfg.get('CFG-35');
  const sizing = { thumbnailPx: sizes.thumbnailPx, previewPx: sizes.imagePreviewPx };

  if (kind === 'video') {
    const timeoutMs = Math.min(cfg.get('CFG-34'), 600) * 1000;
    const url = await presignGetObject(version.storageKey, cfg.get('CFG-34'));
    const details = await probeVideo(url, timeoutMs);
    const png = await posterFrame(url, cfg.get('CFG-86'), details.durationSec, timeoutMs);
    const still = await makeStillDerivatives(png, sizing);
    return {
      files: [
        { name: 'thumbnail', body: still.thumbnail },
        { name: 'poster', body: still.still },
      ],
      media: details,
    };
  }

  if (version.sizeBytes > MAX_PREVIEW_SOURCE_BYTES) throw new MediaUnreadableError('too_large_for_preview');
  const source = await readObject(version.storageKey);

  if (kind === 'pdf') {
    const page = await renderPdfFirstPage(source, sizes.imagePreviewPx);
    const still = await makeStillDerivatives(page.png, sizing);
    return {
      files: [
        { name: 'thumbnail', body: still.thumbnail },
        { name: 'preview', body: still.still },
      ],
      media: { pages: page.pages },
    };
  }

  const image = await makeImageDerivatives(source, sizing);
  return {
    files: [
      { name: 'thumbnail', body: image.thumbnail },
      { name: 'preview', body: image.preview },
    ],
    media: { width: image.width, height: image.height },
  };
}

export async function runMediaJob(data: VersionJobData, options: { final: boolean }): Promise<MediaOutcome> {
  const version = await loadVersion(data);
  if (!version || version.processingState !== 'processing') return 'skipped';

  const kind = previewKindFor(version.fileType);
  // PSD, AI, ZIP: never have a preview (a file-type icon is shown).
  if (!kind) return finishWithoutPreview(version, null);

  let built: Built;
  try {
    built = await buildDerivatives(version, kind);
  } catch (error) {
    if (error instanceof MediaUnreadableError) return finishWithoutPreview(version, error.reason);
    if (!options.final) throw error;
    return finishWithoutPreview(version, error instanceof Error ? error.message : 'preview_error');
  }

  const keys: Record<'thumbnail' | 'preview' | 'poster', string | null> = {
    thumbnail: null,
    preview: null,
    poster: null,
  };
  for (const file of built.files) {
    const key = derivedKey(version.storageKey, file.name);
    await putObject(key, file.body, 'image/webp');
    keys[file.name] = key;
  }
  const derivedBytes = built.files.reduce((sum, f) => sum + f.body.length, 0);

  return withTransaction(async (session) => {
    const done = await transition(
      version,
      ['processing'],
      {
        processingState: 'available',
        processingError: null,
        previewKeys: keys,
        media: {
          width: built.media.width ?? null,
          height: built.media.height ?? null,
          durationSec: built.media.durationSec ?? null,
          codec: built.media.codec ?? null,
          frameRate: built.media.frameRate ?? null,
          pages: built.media.pages ?? null,
        },
        derivedBytes,
        countedBytes: version.sizeBytes + derivedBytes,
      },
      session,
    );
    if (!done) return 'skipped';
    // Previews count toward storage (project decision); re-runs only add the difference.
    await adjustStorageUsed(
      version.workspaceId,
      version.sizeBytes + derivedBytes - version.countedBytes,
      session,
    );
    await updateCurrentVersion(version.workspaceId, version.assetId, session);
    // Week 4: in-app notification PC-05 "{fileName} is ready." to the uploader.
    return 'available';
  });
}

async function finishWithoutPreview(version: AssetVersionDoc, reason: string | null): Promise<MediaOutcome> {
  if (reason) logger.info({ versionId: version._id, reason }, 'No preview for version');
  const outcome = await withTransaction(async (session) => {
    const done = await transition(
      version,
      ['processing'],
      {
        processingState: 'available_no_preview',
        processingError: reason?.slice(0, 500) ?? null,
        previewKeys: { thumbnail: null, preview: null, poster: null },
        derivedBytes: 0,
        countedBytes: version.sizeBytes,
      },
      session,
    );
    if (!done) return 'skipped' as const;
    await adjustStorageUsed(version.workspaceId, version.sizeBytes - version.countedBytes, session);
    await updateCurrentVersion(version.workspaceId, version.assetId, session);
    return 'available_no_preview' as const;
  });
  if (outcome === 'available_no_preview') {
    // Remove any previews left from a partly finished earlier attempt.
    await Promise.all(
      (['thumbnail', 'preview', 'poster'] as const).map((n) =>
        deleteObject(derivedKey(version.storageKey, n)),
      ),
    );
  }
  return outcome;
}

export async function finalizeMediaFailure(data: VersionJobData, reason: string): Promise<void> {
  const version = await loadVersion(data);
  if (version?.processingState === 'processing') await finishWithoutPreview(version, reason);
}

// ---------------------------------------------------------------------------------------------
// Asset page: status and previews (P-22 messages, BR-22.1)
// ---------------------------------------------------------------------------------------------

export interface VersionView {
  id: string;
  assetId: string;
  number: number;
  fileName: string;
  fileType: string;
  sizeBytes: number;
  processingState: ProcessingState;
  /** §4.7: the version's own review state (kept when a higher version becomes current). */
  reviewState: ReviewState;
  isCurrent: boolean;
  /** A higher version has become current: read-only, no new decisions (§4.7, P-41 step 7). */
  isSuperseded: boolean;
  /** PC-04 preparing, PC-01 blocked, PC-02 scan failed, PC-03 no preview; null otherwise. */
  notice: { messageId: MessageId; message: string } | null;
  hasPreviewType: boolean;
  media: {
    width: number | null;
    height: number | null;
    durationSec: number | null;
    codec: string | null;
    frameRate: number | null;
    pages: number | null;
  } | null;
  /** Short-lived addresses (CFG-31). Only for Available versions (BR-22.1). */
  urls: {
    thumbnail: string | null;
    preview: string | null;
    poster: string | null;
    /** Videos play the original file (no transcoding). */
    playback: string | null;
  } | null;
  uploadedBy: { id: string; name: string };
  createdAt: Date;
}

function noticeFor(version: AssetVersionDoc): VersionView['notice'] {
  const id: MessageId | null =
    version.processingState === 'processing'
      ? 'PC-04'
      : version.processingState === 'blocked'
        ? 'PC-01'
        : version.processingState === 'scan_failed'
          ? 'PC-02'
          : version.processingState === 'available_no_preview'
            ? 'PC-03'
            : null;
  return id ? { messageId: id, message: formatMessage(id, { fileName: version.fileName }) } : null;
}

/** True when a higher-numbered version is the asset's current version. */
async function isSuperseded(version: AssetVersionDoc, currentVersionId: string | null): Promise<boolean> {
  if (!currentVersionId || currentVersionId === version._id) return false;
  const current = await AssetVersion.findOne({ workspaceId: version.workspaceId, _id: currentVersionId })
    .select({ number: 1 })
    .lean();
  return Boolean(current && current.number > version.number);
}

async function toView(version: AssetVersionDoc, currentVersionId: string | null): Promise<VersionView> {
  const [users, superseded] = await Promise.all([
    findUsersByIds([version.uploadedBy]),
    isSuperseded(version, currentVersionId),
  ]);
  let urls: VersionView['urls'] = null;
  if (AVAILABLE.includes(version.processingState)) {
    const ttl = cfg.get('CFG-31').downloadSec;
    const sign = (key: string | null | undefined) =>
      key ? presignGetObject(key, ttl) : Promise.resolve(null);
    const [thumbnail, preview, poster, playback] = await Promise.all([
      sign(version.previewKeys?.thumbnail),
      sign(version.previewKeys?.preview),
      sign(version.previewKeys?.poster),
      previewKindFor(version.fileType) === 'video' ? sign(version.storageKey) : Promise.resolve(null),
    ]);
    urls = { thumbnail, preview, poster, playback };
  }
  const m = version.media;
  return {
    id: version._id,
    assetId: version.assetId,
    number: version.number,
    fileName: version.fileName,
    fileType: version.fileType,
    sizeBytes: version.sizeBytes,
    processingState: version.processingState,
    reviewState: version.reviewState,
    isCurrent: version._id === currentVersionId,
    isSuperseded: superseded,
    notice: noticeFor(version),
    hasPreviewType: previewKindFor(version.fileType) !== null,
    media:
      version.processingState === 'available' && m
        ? {
            width: m.width ?? null,
            height: m.height ?? null,
            durationSec: m.durationSec ?? null,
            codec: m.codec ?? null,
            frameRate: m.frameRate ?? null,
            pages: m.pages ?? null,
          }
        : null,
    urls,
    uploadedBy: { id: version.uploadedBy, name: displayName(users.get(version.uploadedBy)) },
    createdAt: version.createdAt,
  };
}

/** The version, if its asset is Active and its project isn't in Trash; otherwise 404. */
async function loadVisibleVersion(
  workspaceId: string,
  assetId: string,
  versionId: string,
  options: { writable?: boolean } = {},
) {
  const asset = await Asset.findOne({ workspaceId, _id: assetId, state: 'active' }).lean();
  if (!asset) throw notFound('ASSET_NOT_FOUND');
  if (options.writable) await requireWritableProject(workspaceId, asset.projectId);
  else await requireReadableProject(workspaceId, asset.projectId);
  const version = await AssetVersion.findOne({ workspaceId, assetId, _id: versionId }).lean();
  if (!version) throw notFound('VERSION_NOT_FOUND');
  return { asset, version };
}

export async function getVersionView(
  workspaceId: string,
  assetId: string,
  versionId: string,
): Promise<VersionView> {
  const { asset, version } = await loadVisibleVersion(workspaceId, assetId, versionId);
  return toView(version, asset.currentVersionId ?? null);
}

// ---------------------------------------------------------------------------------------------
// P-23 Retry a failed scan or preview
// ---------------------------------------------------------------------------------------------

interface RetryInput {
  workspaceId: string;
  assetId: string;
  versionId: string;
  userId: string;
  scope: PermissionScope;
  actor: AuditActor;
}

const alreadyRunning = () =>
  new AppError({ status: 409, code: 'PROCESSING_IN_PROGRESS', messageId: 'PC-07' });

function refuseForState(version: AssetVersionDoc): AppError | null {
  const state = version.processingState;
  if (state === 'uploaded' || state === 'scanning' || state === 'processing') return alreadyRunning();
  if (state === 'blocked') {
    // Blocked files can't be retried (P-23 limitation).
    return new AppError({
      status: 409,
      code: 'FILE_BLOCKED',
      messageId: 'PC-01',
      params: { fileName: version.fileName },
    });
  }
  return null;
}

async function retry(
  input: RetryInput,
  kind: 'scan' | 'process',
): Promise<{ view: VersionView; queued: boolean }> {
  const { asset, version } = await loadVisibleVersion(input.workspaceId, input.assetId, input.versionId, {
    writable: true,
  });
  // Members may retry only their own uploads (P-23 "Who").
  if (input.scope === 'own' && version.uploadedBy !== input.userId) throw forbidden();

  const refusal = refuseForState(version);
  if (refusal) throw refusal;

  if (kind === 'scan') {
    if (version.processingState !== 'scan_failed')
      return { view: await toView(version, asset.currentVersionId ?? null), queued: false };
  } else {
    if (version.processingState === 'scan_failed') {
      throw new AppError({
        status: 409,
        code: 'SCAN_REQUIRED',
        messageId: 'PC-02',
        params: { fileName: version.fileName },
      });
    }
    if (version.processingState === 'available')
      return { view: await toView(version, asset.currentVersionId ?? null), queued: false };
    // Only when making the preview failed, not for types that never have one.
    if (!previewKindFor(version.fileType) || !version.processingError) {
      throw new AppError({ status: 409, code: 'PREVIEW_NOT_SUPPORTED', messageId: 'PC-03' });
    }
  }

  const from: ProcessingState[] = kind === 'scan' ? ['scan_failed'] : ['available_no_preview'];
  const to: ProcessingState = kind === 'scan' ? 'scanning' : 'processing';
  // The state change decides who wins a double click (AC-23.1); the loser sees PC-07.
  const moved = await transition(version, from, { processingState: to, processingError: null });
  if (!moved) throw alreadyRunning();

  try {
    await enqueueVersionJob(kind, {
      workspaceId: version.workspaceId,
      assetId: version.assetId,
      versionId: version._id,
    });
  } catch (error) {
    await transition(version, [to], {
      processingState: version.processingState,
      processingError: version.processingError,
    });
    throw error;
  }
  await recordAudit(input.actor, {
    action: 'PROCESSING_RETRIED',
    workspaceId: input.workspaceId,
    entityType: 'asset_version',
    entityId: version._id,
    metadata: { assetId: version.assetId, kind: kind === 'scan' ? 'scan' : 'preview' },
  });
  return { view: await toView(moved, asset.currentVersionId ?? null), queued: true };
}

export const retryScan = (input: RetryInput) => retry(input, 'scan');
export const retryPreview = (input: RetryInput) => retry(input, 'process');

// ---------------------------------------------------------------------------------------------
// Clean-up (CFG-77): stuck versions and quarantine retention
// ---------------------------------------------------------------------------------------------

/**
 * Safety net for AC-22.3: a version left in an in-between state with no live job (for example
 * the worker died right after a state change) is queued again; one whose job has finally
 * failed gets its final state. Each kind waits well past its time limit before acting.
 */
export async function sweepStalledVersions(
  now = new Date(),
): Promise<{ requeued: number; finalized: number }> {
  const graceMs = 15 * 60_000;
  const groups = [
    {
      kind: 'scan' as const,
      states: ['uploaded', 'scanning'] as ProcessingState[],
      olderThan: new Date(now.getTime() - cfg.get('CFG-32') * 1000 - graceMs),
      finalize: (d: VersionJobData) => finalizeScanFailure(d, 'scan_job_failed'),
    },
    {
      kind: 'process' as const,
      states: ['processing'] as ProcessingState[],
      olderThan: new Date(now.getTime() - cfg.get('CFG-34') * 1000 - graceMs),
      finalize: (d: VersionJobData) => finalizeMediaFailure(d, 'preview_job_failed'),
    },
  ];
  let requeued = 0;
  let finalized = 0;
  for (const group of groups) {
    const stuck = await AssetVersion.find({
      processingState: { $in: group.states },
      updatedAt: { $lte: group.olderThan },
    })
      .setOptions({ skipTenantCheck: true })
      .select({ workspaceId: 1, assetId: 1, _id: 1 })
      .limit(200)
      .lean();
    for (const v of stuck) {
      const data = { workspaceId: v.workspaceId, assetId: v.assetId, versionId: v._id };
      const state = await versionJobState(group.kind, v._id);
      if (isActiveJobState(state)) continue;
      if (state === 'failed') {
        await group.finalize(data);
        finalized += 1;
      } else {
        await enqueueVersionJob(group.kind, data);
        requeued += 1;
      }
    }
  }
  return { requeued, finalized };
}

/** Deletes quarantined files after CFG-36 (P-22 step 3). */
export async function purgeQuarantinedFiles(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - cfg.get('CFG-36') * 1000);
  const due = await AssetVersion.find({
    processingState: 'blocked',
    blockedAt: { $lte: before },
    quarantineKey: { $ne: null },
  })
    .setOptions({ skipTenantCheck: true })
    .select({ workspaceId: 1, quarantineKey: 1 })
    .limit(500)
    .lean();
  for (const v of due) {
    if (v.quarantineKey) await deleteFromQuarantine(v.quarantineKey);
    await AssetVersion.updateOne(
      { workspaceId: v.workspaceId, _id: v._id },
      { $set: { quarantineKey: null } },
    );
  }
  return due.length;
}
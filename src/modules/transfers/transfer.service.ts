// File: src/modules/transfers/transfer.service.ts

import { cfg } from '../../config/cfg.service.js';
import { allowedOrigins, env } from '../../config/env.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { hashSecret } from '../../lib/crypto.js';
import { contentMatchesExtension, extensionOf, mimeTypeFor } from '../../lib/file-type.js';
import { verifyHuman } from '../../lib/human-check/index.js';
import { logger } from '../../lib/logger.js';
import { maxScannableBytes } from '../../lib/scanner/index.js';
import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  deleteObjectOrThrow,
  headObject,
  listUploadedParts,
  presignGetObject,
  presignUploadPart,
  readHead,
} from '../../lib/storage/index.js';
import type { TransferFileState, TransferState } from '../../shared/enums/index.js';
import { formatMessage, type MessageId, type MessageParams } from '../../shared/messages/index.js';
import { formatBytes } from '../../utils/bytes.js';
import { formatIstDate, startOfIstDay } from '../../utils/dates.js';
import { newId, newToken } from '../../utils/id.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { enqueueOutbox } from '../outbox/outbox.service.js';

import { Transfer, type TransferDoc, type TransferFileDoc } from './transfer.model.js';

/**
 * Public Quick Transfer: send (P-48) and receive (P-49). No account, no workspace.
 *
 *   Uploading → Checking → Active / Blocked;  Active → Expired;  any → Deleted (sender)
 *
 * The sender gets a private manage token when the transfer starts. It authorises the uploads
 * and, once the link is given, only deleting (BR-48.1). The download link token is derived
 * from it (HMAC), so finishing twice shows the same link, and only hashes are stored.
 */

const MAX_FILE_NAME = 200;
const limits = () => cfg.get('CFG-59');
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

const hashManageToken = (token: string) => hashSecret('transfer-manage-token', token);
const hashLinkToken = (token: string) => hashSecret('transfer-token', token);
const linkTokenFor = (manageToken: string) => hashSecret('transfer-link', manageToken);

const appUrl = () => allowedOrigins[0] ?? env.APP_URL;
/** Recipient page. */
export const downloadLinkFor = (linkToken: string) => `${appUrl()}/t/${linkToken}`;
/** Sender's delete page; the token is after "#", so it never reaches server logs. */
export const manageLinkFor = (transferId: string, manageToken: string) =>
  `${appUrl()}/t/manage/${transferId}#${manageToken}`;

const notice = (messageId: MessageId, params: MessageParams = {}) => ({
  messageId,
  message: formatMessage(messageId, params),
  params,
});

const unavailable = () => new AppError({ status: 404, code: 'TRANSFER_NOT_FOUND', messageId: 'TR-11' });

function allowedExtensions(): string[] {
  const types = cfg.get('CFG-24');
  return [...types.withPreview, ...types.withoutPreview];
}
const typeList = () =>
  allowedExtensions()
    .map((t) => t.toUpperCase())
    .join(', ');

function fileError(messageId: MessageId, params: MessageParams, index: number): AppError {
  return new AppError({
    status: 422,
    code: 'FILE_NOT_ALLOWED',
    messageId,
    field: `files.${index}`,
    params,
  });
}

/** TR-01 text and the numbers the send page needs. */
export function transferRules() {
  const l = limits();
  const days = Math.round(l.expirySec / 86_400);
  return {
    maxFiles: l.maxFiles,
    maxTotalBytes: l.maxTotalBytes,
    expiryDays: days,
    maxDownloads: l.maxDownloads,
    allowedTypes: allowedExtensions(),
    partSize: cfg.get('CFG-27'),
    notice: notice('TR-01', { files: l.maxFiles, size: formatBytes(l.maxTotalBytes), days }),
    consentLabel: formatMessage('TR-15'),
  };
}

// ---------------------------------------------------------------------------------------------
// P-48 step 3: start
// ---------------------------------------------------------------------------------------------

export interface PartUrl {
  partNumber: number;
  url: string;
}

async function presignParts(key: string, uploadId: string, partNumbers: number[]): Promise<PartUrl[]> {
  const ttl = cfg.get('CFG-31').uploadPartSec;
  return Promise.all(
    partNumbers.map(async (partNumber) => ({
      partNumber,
      url: await presignUploadPart(key, uploadId, partNumber, ttl),
    })),
  );
}

export interface StartTransferInput {
  files: { name: string; sizeBytes: number; lastModified?: number | undefined }[];
  senderEmail?: string | undefined;
  message?: string | undefined;
  consent: boolean;
  humanCheckToken?: string | undefined;
  ip: string;
}

export async function startTransfer(input: StartTransferInput) {
  // Consent (TR-15 / TR-16) and the human check (TR-05) come first.
  if (!input.consent) {
    throw new AppError({ status: 422, code: 'CONSENT_REQUIRED', messageId: 'TR-16', field: 'consent' });
  }
  const human = await verifyHuman(input.humanCheckToken, input.ip);
  if (human !== 'passed') {
    throw new AppError({
      status: human === 'unavailable' ? 503 : 400,
      code: 'HUMAN_CHECK_FAILED',
      messageId: 'TR-05',
      field: 'humanCheckToken',
    });
  }

  const l = limits();
  // TR-04: per IP per calendar day (IST).
  const today = await Transfer.countDocuments({ creatorIp: input.ip, createdAt: { $gte: startOfIstDay() } });
  if (today >= l.transfersPerIpPerDay) {
    throw new AppError({
      status: 429,
      code: 'TRANSFER_DAILY_LIMIT',
      messageId: 'TR-04',
      params: { max: l.transfersPerIpPerDay },
    });
  }

  if (input.files.length > l.maxFiles) {
    throw new AppError({
      status: 422,
      code: 'TOO_MANY_FILES',
      messageId: 'TR-03',
      params: { max: l.maxFiles },
    });
  }
  // Each file (FF-11), then the total (TR-02).
  const planned = input.files.map((file, index) => {
    if (file.name.length > MAX_FILE_NAME) {
      throw fileError('FD-20', { fileName: `${file.name.slice(0, 40)}…` }, index);
    }
    const extension = extensionOf(file.name);
    if (!allowedExtensions().includes(extension)) {
      throw fileError('FD-17', { fileName: file.name, typeList: typeList() }, index);
    }
    if (file.sizeBytes <= 0) throw fileError('FD-19', { fileName: file.name }, index);
    const maxFile = Math.min(l.maxTotalBytes, maxScannableBytes(extension));
    if (file.sizeBytes > maxFile) {
      throw fileError(
        'FD-18',
        { fileName: file.name, size: formatBytes(file.sizeBytes), max: formatBytes(maxFile) },
        index,
      );
    }
    return { ...file, extension };
  });
  const totalBytes = planned.reduce((sum, f) => sum + f.sizeBytes, 0);
  if (totalBytes > l.maxTotalBytes) {
    throw new AppError({
      status: 422,
      code: 'TRANSFER_TOO_LARGE',
      messageId: 'TR-02',
      params: { size: formatBytes(totalBytes), max: formatBytes(l.maxTotalBytes) },
    });
  }

  const transferId = newId('trf');
  const manageToken = newToken(32);
  const uploadExpiresAt = new Date(Date.now() + cfg.get('CFG-30') * 1000);
  const partSize = cfg.get('CFG-27');
  const files: (TransferFileDoc & { parts: PartUrl[] })[] = [];
  try {
    for (const file of planned) {
      const fileId = newId('tfl');
      // BR-48.2: a separate area, no workspace, and no user file name in the key.
      const storageKey = `public/${transferId}/${fileId}`;
      const contentType = mimeTypeFor(file.extension);
      const uploadId = await createMultipartUpload(storageKey, contentType);
      const partCount = Math.ceil(file.sizeBytes / partSize);
      files.push({
        _id: fileId,
        name: file.name,
        extension: file.extension,
        contentType,
        sizeBytes: file.sizeBytes,
        lastModified: file.lastModified ?? null,
        storageKey,
        storageUploadId: uploadId,
        partSize,
        partCount,
        state: 'uploading',
        scanDetail: null,
        quarantineKey: null,
        removedAt: null,
        parts: await presignParts(storageKey, uploadId, range(partCount)),
      });
    }
    await Transfer.create({
      _id: transferId,
      manageTokenHash: hashManageToken(manageToken),
      senderEmail: input.senderEmail ?? null,
      message: input.message ?? null,
      files: files.map(({ parts: _parts, ...f }) => f),
      totalBytes,
      uploadExpiresAt,
      creatorIp: input.ip,
    });
  } catch (error) {
    // Nothing is left half-started in storage.
    await Promise.allSettled(
      files
        .filter((f) => f.storageUploadId)
        .map((f) => abortMultipartUpload(f.storageKey, f.storageUploadId!)),
    );
    throw error;
  }

  return {
    transferId,
    manageToken,
    uploadExpiresAt,
    files: files.map((f) => ({
      id: f._id,
      name: f.name,
      sizeBytes: f.sizeBytes,
      partSize: f.partSize,
      partCount: f.partCount,
      parts: f.parts,
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Sender: status, part addresses, complete each file, finish, delete
// ---------------------------------------------------------------------------------------------

async function loadForSender(transferId: string, manageToken: string | undefined): Promise<TransferDoc> {
  if (!manageToken || manageToken.length > 200) throw unavailable();
  const transfer = (await Transfer.findOne({
    _id: transferId,
    manageTokenHash: hashManageToken(manageToken),
  }).lean()) as TransferDoc | null;
  if (!transfer || transfer.state === 'deleted') throw unavailable();
  return transfer;
}

function requireUploading(transfer: TransferDoc): void {
  if (transfer.state !== 'uploading') {
    throw new AppError({ status: 409, code: 'TRANSFER_NOT_UPLOADING', messageId: 'GEN-01' });
  }
  if (transfer.uploadExpiresAt <= new Date()) {
    throw new AppError({
      status: 410,
      code: 'UPLOAD_EXPIRED',
      messageId: 'UP-10',
      params: { fileName: transfer.files[0]?.name ?? '', hours: Math.round(cfg.get('CFG-30') / 3600) },
    });
  }
}

function findFile(transfer: TransferDoc, fileId: string): TransferFileDoc {
  const file = transfer.files.find((f) => f._id === fileId);
  if (!file) throw unavailable();
  return file;
}

export interface SenderView {
  id: string;
  state: TransferState;
  totalBytes: number;
  uploadExpiresAt: Date;
  expiresAt: Date | null;
  downloadCount: number;
  files: {
    id: string;
    name: string;
    sizeBytes: number;
    state: TransferFileState;
    partSize: number;
    partCount: number;
    /** While uploading: the parts storage already has, so only the rest are sent (resume). */
    uploadedParts: number[];
  }[];
}

async function toSenderView(t: TransferDoc): Promise<SenderView> {
  return {
    id: t._id,
    state: t.state,
    totalBytes: t.totalBytes,
    uploadExpiresAt: t.uploadExpiresAt,
    expiresAt: t.expiresAt ?? null,
    downloadCount: t.downloadCount,
    files: await Promise.all(
      t.files.map(async (f) => ({
        id: f._id,
        name: f.name,
        sizeBytes: f.sizeBytes,
        state: f.state,
        partSize: f.partSize,
        partCount: f.partCount,
        uploadedParts:
          t.state === 'uploading' && f.state === 'uploading' && f.storageUploadId
            ? (await listUploadedParts(f.storageKey, f.storageUploadId)).map((p) => p.partNumber)
            : [],
      })),
    ),
  };
}

export async function getSenderView(
  transferId: string,
  manageToken: string | undefined,
): Promise<SenderView> {
  return toSenderView(await loadForSender(transferId, manageToken));
}

export async function renewTransferPartUrls(
  transferId: string,
  manageToken: string | undefined,
  fileId: string,
  partNumbers?: number[],
): Promise<{ parts: PartUrl[]; uploadedParts: number[] }> {
  const transfer = await loadForSender(transferId, manageToken);
  requireUploading(transfer);
  const file = findFile(transfer, fileId);
  if (file.state !== 'uploading' || !file.storageUploadId) {
    throw new AppError({ status: 409, code: 'FILE_ALREADY_UPLOADED', messageId: 'GEN-01' });
  }
  const uploaded = (await listUploadedParts(file.storageKey, file.storageUploadId)).map((p) => p.partNumber);
  const wanted = (partNumbers ?? range(file.partCount).filter((n) => !uploaded.includes(n))).filter(
    (n) => n >= 1 && n <= file.partCount,
  );
  return {
    parts: await presignParts(file.storageKey, file.storageUploadId, wanted),
    uploadedParts: uploaded,
  };
}

async function setFileState(
  transferId: string,
  fileId: string,
  from: TransferFileState[],
  set: Record<string, unknown>,
): Promise<boolean> {
  const prefixed = Object.fromEntries(Object.entries(set).map(([k, v]) => [`files.$[f].${k}`, v]));
  const result = await Transfer.updateOne(
    { _id: transferId },
    { $set: prefixed },
    { arrayFilters: [{ 'f._id': fileId, 'f.state': { $in: from } }] },
  );
  return result.modifiedCount === 1;
}

/** One file's parts are all in storage (P-21 step 7 for transfers). */
export async function completeTransferFile(
  transferId: string,
  manageToken: string | undefined,
  fileId: string,
): Promise<{ id: string; state: TransferFileState }> {
  const transfer = await loadForSender(transferId, manageToken);
  const file = findFile(transfer, fileId);
  if (file.state !== 'uploading') return { id: file._id, state: file.state }; // repeated call
  requireUploading(transfer);
  if (!file.storageUploadId) throw unavailable();

  const stored = await listUploadedParts(file.storageKey, file.storageUploadId);
  const have = new Set(stored.map((p) => p.partNumber));
  const missing = range(file.partCount).filter((n) => !have.has(n));
  if (missing.length > 0) {
    throw new AppError({
      status: 409,
      code: 'UPLOAD_PARTS_MISSING',
      messageId: 'UP-06',
      params: { fileName: file.name, missingParts: missing.slice(0, 50).join(',') },
    });
  }
  await completeMultipartUpload(
    file.storageKey,
    file.storageUploadId,
    stored.sort((a, b) => a.partNumber - b.partNumber),
  );

  // Size (UP-16) and real type (FD-17): the file is dropped from the transfer if either fails.
  const head = await headObject(file.storageKey);
  const index = transfer.files.findIndex((f) => f._id === fileId);
  if (!head || head.size !== file.sizeBytes) {
    await deleteObjectOrThrow(file.storageKey);
    await setFileState(transferId, fileId, ['uploading'], {
      state: 'rejected',
      scanDetail: 'size_mismatch',
      removedAt: new Date(),
    });
    throw new AppError({
      status: 422,
      code: 'UPLOAD_INCOMPLETE',
      messageId: 'UP-16',
      params: { fileName: file.name },
    });
  }
  if (!contentMatchesExtension(file.extension, await readHead(file.storageKey))) {
    await deleteObjectOrThrow(file.storageKey);
    await setFileState(transferId, fileId, ['uploading'], {
      state: 'rejected',
      scanDetail: 'type_mismatch',
      removedAt: new Date(),
    });
    throw fileError('FD-17', { fileName: file.name, typeList: typeList() }, index);
  }
  await setFileState(transferId, fileId, ['uploading'], { state: 'uploaded', storageUploadId: null });
  return { id: file._id, state: 'uploaded' };
}

export interface FinishedTransfer {
  transferId: string;
  downloadLink: string;
  manageLink: string;
  expiresAt: Date;
  notices: ReturnType<typeof notice>[];
}

/** P-48 steps 4–5: all files are in; scanning starts and the sender gets the links. */
export async function finishTransfer(
  transferId: string,
  manageToken: string | undefined,
  actor: AuditActor,
): Promise<FinishedTransfer> {
  const transfer = await loadForSender(transferId, manageToken);
  const linkToken = linkTokenFor(manageToken!);
  const result = (expiresAt: Date): FinishedTransfer => ({
    transferId,
    downloadLink: downloadLinkFor(linkToken),
    manageLink: manageLinkFor(transferId, manageToken!),
    expiresAt,
    notices: [notice('TR-06'), notice('TR-07')],
  });
  // Finishing again (for example after a dropped response) shows the same links.
  if (transfer.state !== 'uploading' && transfer.expiresAt) return result(transfer.expiresAt);
  requireUploading(transfer);

  const pending = transfer.files.filter((f) => f.state === 'uploading');
  if (pending.length > 0) {
    throw new AppError({
      status: 409,
      code: 'UPLOADS_PENDING',
      messageId: 'UP-06',
      params: { fileName: pending[0]!.name, missingParts: '' },
    });
  }
  const ready = transfer.files.filter((f) => f.state === 'uploaded');
  if (ready.length === 0) throw unavailable();

  const expiresAt = new Date(Date.now() + limits().expirySec * 1000);
  await withTransaction(async (session) => {
    const moved = await Transfer.updateOne(
      { _id: transferId, state: 'uploading' },
      { $set: { state: 'checking', tokenHash: hashLinkToken(linkToken), expiresAt, finishedAt: new Date() } },
      { session },
    );
    if (moved.modifiedCount !== 1)
      throw new AppError({ status: 409, code: 'TRANSFER_NOT_UPLOADING', messageId: 'GEN-01' });
    for (const file of ready) {
      await enqueueOutbox('transfer.scan', { transferId, fileId: file._id }, { session });
    }
    await recordAudit(
      actor,
      {
        action: 'TRANSFER_CREATED',
        workspaceId: null,
        entityType: 'transfer',
        entityId: transferId,
        metadata: {
          files: ready.length,
          totalBytes: transfer.totalBytes,
          hasSenderEmail: Boolean(transfer.senderEmail),
        },
      },
      session,
    );
  });
  return result(expiresAt);
}

/** Sender deletes early (TR-13), or cancels while uploading. Files go at once. */
export async function deleteTransfer(
  transferId: string,
  manageToken: string | undefined,
  actor: AuditActor,
): Promise<void> {
  const transfer = await loadForSender(transferId, manageToken);
  const ended = await Transfer.findOneAndUpdate(
    { _id: transferId, state: { $nin: ['deleted'] } },
    { $set: { state: 'deleted', endedAt: new Date() } },
  ).lean();
  if (!ended) return;
  await recordAudit(actor, {
    action: 'TRANSFER_DELETED',
    workspaceId: null,
    entityType: 'transfer',
    entityId: transferId,
    metadata: { previousState: transfer.state, by: 'sender' },
  });
  await purgeTransferFiles(transferId);
}

// ---------------------------------------------------------------------------------------------
// P-49 Receive
// ---------------------------------------------------------------------------------------------

export interface RecipientView {
  id: string;
  state: TransferState;
  message: string | null;
  expiresAt: Date | null;
  files: { id: string; name: string; sizeBytes: number; status: 'checking' | 'ready' | 'removed' }[];
  canDownload: boolean;
  notices: ReturnType<typeof notice>[];
  /** Seconds between automatic refreshes while files are being checked (CFG-83), else null. */
  refreshSec: number | null;
}

async function loadByLink(linkToken: string): Promise<TransferDoc> {
  if (!linkToken || linkToken.length > 200) throw unavailable();
  const transfer = (await Transfer.findOne({
    tokenHash: hashLinkToken(linkToken),
  }).lean()) as TransferDoc | null;
  if (!transfer || transfer.state === 'deleted' || transfer.state === 'uploading') throw unavailable();
  return transfer;
}

const isExpired = (t: TransferDoc, now = new Date()) =>
  t.state === 'expired' || (t.expiresAt !== null && t.expiresAt !== undefined && t.expiresAt <= now);

function expiredError(t: TransferDoc): AppError {
  return new AppError({
    status: 410,
    code: 'TRANSFER_EXPIRED',
    messageId: 'TR-10',
    params: { date: formatIstDate(t.expiresAt ?? new Date()) },
  });
}

const fileStatus = (state: TransferFileState): 'checking' | 'ready' | 'removed' =>
  state === 'clean' ? 'ready' : state === 'uploaded' ? 'checking' : 'removed';

export async function getRecipientView(linkToken: string): Promise<RecipientView> {
  const t = await loadByLink(linkToken);
  if (isExpired(t)) throw expiredError(t);

  const notices: RecipientView['notices'] = [];
  const shown = t.files.filter((f) => f.state !== 'rejected');
  const removed = shown.filter((f) => f.state === 'infected' || f.state === 'failed');
  const checking = shown.some((f) => f.state === 'uploaded');
  const limitReached = t.downloadCount >= limits().maxDownloads;

  if (t.state === 'blocked') notices.push(notice('TR-14'));
  else {
    if (checking) notices.push(notice('TR-08'));
    if (removed.length > 0) {
      notices.push(notice('TR-09', { n: removed.length, names: removed.map((f) => f.name).join(', ') }));
    }
    if (limitReached) notices.push(notice('TR-12'));
  }
  return {
    id: t._id,
    state: t.state,
    message: t.message ?? null,
    expiresAt: t.expiresAt ?? null,
    files: shown.map((f) => ({
      id: f._id,
      name: f.name,
      sizeBytes: f.sizeBytes,
      status: fileStatus(f.state),
    })),
    canDownload: t.state !== 'blocked' && !limitReached,
    notices,
    refreshSec: checking ? cfg.get('CFG-83') : null,
  };
}

/** P-49 step 4: a short-lived address; each one issued counts as a download (project decision). */
export async function createTransferDownload(
  linkToken: string,
  fileId: string,
  actor: AuditActor,
): Promise<{ url: string; fileName: string; sizeBytes: number; expiresAt: Date }> {
  const t = await loadByLink(linkToken);
  if (isExpired(t)) throw expiredError(t);
  if (t.state === 'blocked')
    throw new AppError({ status: 409, code: 'TRANSFER_BLOCKED', messageId: 'TR-14' });
  const file = findFile(t, fileId);
  // BR-49.1: only clean files.
  if (file.state === 'uploaded') {
    throw new AppError({ status: 409, code: 'FILE_BEING_CHECKED', messageId: 'TR-08' });
  }
  if (file.state !== 'clean') throw unavailable();

  const max = limits().maxDownloads;
  const counted = await Transfer.findOneAndUpdate(
    {
      _id: t._id,
      state: { $in: ['checking', 'active'] },
      expiresAt: { $gt: new Date() },
      downloadCount: { $lt: max },
    },
    { $inc: { downloadCount: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!counted) {
    const latest = (await Transfer.findById(t._id).lean()) as TransferDoc | null;
    if (!latest || latest.state === 'deleted') throw unavailable();
    if (isExpired(latest)) throw expiredError(latest);
    throw new AppError({ status: 429, code: 'TRANSFER_DOWNLOAD_LIMIT', messageId: 'TR-12' });
  }

  const ttl = cfg.get('CFG-31').downloadSec;
  const url = await presignGetObject(file.storageKey, ttl, { downloadName: file.name });
  await recordAudit(actor, {
    action: 'TRANSFER_DOWNLOADED',
    workspaceId: null,
    entityType: 'transfer',
    entityId: t._id,
    metadata: { fileId: file._id, fileName: file.name, downloadCount: counted.downloadCount },
  });
  return {
    url,
    fileName: file.name,
    sizeBytes: file.sizeBytes,
    expiresAt: new Date(Date.now() + ttl * 1000),
  };
}

/** "Report abuse" on the download page (BR-48.3): emails support with the transfer ID. */
export async function reportTransferAbuse(
  linkToken: string,
  details: string | undefined,
  ip: string,
): Promise<void> {
  const t = (await Transfer.findOne({ tokenHash: hashLinkToken(linkToken) }).lean()) as TransferDoc | null;
  if (!t) throw unavailable();
  await withTransaction(async (session) => {
    await Transfer.updateOne({ _id: t._id }, { $inc: { abuseReports: 1 } }, { session });
    await enqueueOutbox(
      'email.send',
      {
        to: env.SUPPORT_EMAIL,
        subject: `Abuse report: public transfer ${t._id}`,
        text: [
          `Transfer: ${t._id}`,
          `State: ${t.state}`,
          `Files: ${t.files.map((f) => f.name).join(', ')}`,
          `Created from IP: ${t.creatorIp}`,
          `Reported from IP: ${ip}`,
          `Reports so far: ${(t.abuseReports ?? 0) + 1}`,
          '',
          `Details: ${details?.trim() || '(none given)'}`,
        ].join('\n'),
        tag: 'transfer-abuse',
      },
      { session },
    );
  });
}

// ---------------------------------------------------------------------------------------------
// Storage clean-up (P-48 step 7, BR-49.2)
// ---------------------------------------------------------------------------------------------

/**
 * Deletes a finished transfer's files. Infected files stay in quarantine until CFG-36 (see
 * purgeTransferQuarantine). Storage errors leave `purgedAt` unset so the next run retries.
 */
export async function purgeTransferFiles(transferId: string): Promise<boolean> {
  const t = (await Transfer.findById(transferId).lean()) as TransferDoc | null;
  if (!t || t.purgedAt) return false;
  try {
    for (const file of t.files) {
      if (file.storageUploadId) await abortMultipartUpload(file.storageKey, file.storageUploadId);
      await deleteObjectOrThrow(file.storageKey);
    }
  } catch (error) {
    logger.error({ err: error, transferId }, 'Transfer purge failed; will retry next run');
    return false;
  }
  await Transfer.updateOne({ _id: transferId }, { $set: { purgedAt: new Date() } });
  return true;
}
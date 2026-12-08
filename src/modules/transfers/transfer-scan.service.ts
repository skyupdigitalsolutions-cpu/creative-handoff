// File: src/modules/transfers/transfer-scan.service.ts

import { cfg } from '../../config/cfg.service.js';
import { logger } from '../../lib/logger.js';
import { scanStoredObject, ScannerUnavailableError } from '../../lib/scanner/index.js';
import {
  deleteFromQuarantine,
  deleteObjectOrThrow,
  headObject,
  moveToQuarantine,
} from '../../lib/storage/index.js';
import type { TransferFileState } from '../../shared/enums/index.js';

import { Transfer, type TransferDoc } from './transfer.model.js';
import { purgeTransferFiles } from './transfer.service.js';

/**
 * P-48 step 4 and 6: scan each transfer file (no previews), then settle the transfer:
 * Active as soon as one file is clean; Blocked when every file is checked and none passed
 * (TR-14), and then its files are deleted. Same scanner and tiers as P-22 (BR-22.2: what
 * can't be scanned is never treated as clean).
 */

export interface TransferScanJobData {
  transferId: string;
  fileId: string;
}

export type TransferScanOutcome = 'clean' | 'infected' | 'failed' | 'skipped';

async function load(transferId: string): Promise<TransferDoc | null> {
  return await Transfer.findById(transferId).lean();
}

async function setFile(
  data: TransferScanJobData,
  state: TransferFileState,
  set: Record<string, unknown> = {},
): Promise<boolean> {
  const fields = Object.fromEntries(
    Object.entries({ state, ...set }).map(([k, v]) => [`files.$[f].${k}`, v]),
  );
  const result = await Transfer.updateOne(
    { _id: data.transferId, state: { $in: ['checking', 'active'] } },
    { $set: fields },
    { arrayFilters: [{ 'f._id': data.fileId, 'f.state': 'uploaded' }] },
  );
  return result.modifiedCount === 1;
}

/** Moves the transfer on once its files' results allow it. Safe to call any number of times. */
export async function settleTransfer(transferId: string): Promise<void> {
  const t = await load(transferId);
  if (!t || (t.state !== 'checking' && t.state !== 'active')) return;
  const anyClean = t.files.some((f) => f.state === 'clean');
  const pending = t.files.some((f) => f.state === 'uploaded');
  if (anyClean && t.state === 'checking') {
    await Transfer.updateOne({ _id: t._id, state: 'checking' }, { $set: { state: 'active' } });
  } else if (!anyClean && !pending) {
    const blocked = await Transfer.updateOne(
      { _id: t._id, state: 'checking' },
      { $set: { state: 'blocked', endedAt: new Date() } },
    );
    if (blocked.modifiedCount === 1) {
      logger.warn({ transferId }, 'Public transfer blocked: no file passed the security check');
      await purgeTransferFiles(transferId);
    }
  }
}

async function removeFile(data: TransferScanJobData, key: string, reason: string): Promise<void> {
  await deleteObjectOrThrow(key);
  await setFile(data, 'failed', { scanDetail: reason.slice(0, 300), removedAt: new Date() });
}

export async function runTransferScanJob(
  data: TransferScanJobData,
  options: { final: boolean },
): Promise<TransferScanOutcome> {
  const t = await load(data.transferId);
  const file = t?.files.find((f) => f._id === data.fileId);
  if (!t || !file || file.state !== 'uploaded' || (t.state !== 'checking' && t.state !== 'active')) {
    return 'skipped';
  }

  let outcome: TransferScanOutcome;
  if (!(await headObject(file.storageKey))) {
    await setFile(data, 'failed', { scanDetail: 'file_missing', removedAt: new Date() });
    outcome = 'failed';
  } else {
    let verdict;
    try {
      verdict = await scanStoredObject({
        key: file.storageKey,
        sizeBytes: file.sizeBytes,
        extension: file.extension,
      });
    } catch (error) {
      if (!options.final) throw error;
      await removeFile(
        data,
        file.storageKey,
        error instanceof ScannerUnavailableError ? error.message : 'scan_error',
      );
      await settleTransfer(data.transferId);
      return 'failed';
    }
    switch (verdict.kind) {
      case 'clean':
        await setFile(data, 'clean');
        outcome = 'clean';
        break;
      case 'infected': {
        // TR-09: removed and listed; kept in quarantine for CFG-36, never downloadable.
        const quarantineKey = await moveToQuarantine(file.storageKey);
        if (!quarantineKey) await deleteObjectOrThrow(file.storageKey);
        await setFile(data, 'infected', { scanDetail: verdict.threat, quarantineKey, removedAt: new Date() });
        logger.warn(
          { transferId: data.transferId, fileId: data.fileId, threat: verdict.threat },
          'Transfer file blocked',
        );
        outcome = 'infected';
        break;
      }
      case 'too_large':
        await removeFile(data, file.storageKey, 'too_large_for_scanner');
        outcome = 'failed';
        break;
      case 'encrypted':
        await removeFile(data, file.storageKey, `encrypted_archive (${verdict.threat})`);
        outcome = 'failed';
        break;
    }
  }
  await settleTransfer(data.transferId);
  return outcome;
}

/** The last attempt ended with an unexpected error: the file can't be offered (BR-22.2). */
export async function finalizeTransferScanFailure(data: TransferScanJobData, reason: string): Promise<void> {
  const t = await load(data.transferId);
  const file = t?.files.find((f) => f._id === data.fileId);
  if (!file || file.state !== 'uploaded') return;
  await removeFile(data, file.storageKey, reason);
  await settleTransfer(data.transferId);
}

// ---------------------------------------------------------------------------------------------
// Clean-up job (CFG-77)
// ---------------------------------------------------------------------------------------------

export interface TransferCleanup {
  transfersExpired: number;
  transfersAbandoned: number;
  transfersPurged: number;
  transferQuarantinePurged: number;
}

/**
 * - Uploading past CFG-30 (sender left before the link was shown): Deleted.
 * - Checking / Active past CFG-59 expiry: Expired.
 * - Every ended transfer's files are deleted (retried until it works, BR-49.2).
 * - Infected files leave quarantine after CFG-36.
 */
export async function cleanUpTransfers(now = new Date()): Promise<TransferCleanup> {
  const abandoned = await Transfer.updateMany(
    { state: 'uploading', uploadExpiresAt: { $lte: now } },
    { $set: { state: 'deleted', endedAt: now } },
  );
  const expired = await Transfer.updateMany(
    { state: { $in: ['checking', 'active'] }, expiresAt: { $lte: now } },
    { $set: { state: 'expired', endedAt: now } },
  );

  let purged = 0;
  const ended = await Transfer.find({ state: { $in: ['deleted', 'expired', 'blocked'] }, purgedAt: null })
    .select({ _id: 1 })
    .limit(200)
    .lean();
  for (const t of ended) if (await purgeTransferFiles(t._id)) purged += 1;

  let quarantinePurged = 0;
  const before = new Date(now.getTime() - cfg.get('CFG-36') * 1000);
  const quarantined = (await Transfer.find({
    files: { $elemMatch: { quarantineKey: { $ne: null }, removedAt: { $lte: before } } },
  })
    .limit(200)
    .lean()) as TransferDoc[];
  for (const t of quarantined) {
    for (const f of t.files) {
      if (!f.quarantineKey || !f.removedAt || f.removedAt > before) continue;
      try {
        await deleteFromQuarantine(f.quarantineKey);
        await Transfer.updateOne(
          { _id: t._id },
          { $set: { 'files.$[f].quarantineKey': null } },
          { arrayFilters: [{ 'f._id': f._id }] },
        );
        quarantinePurged += 1;
      } catch (error) {
        logger.error({ err: error, transferId: t._id }, 'Could not delete quarantined transfer file');
      }
    }
  }

  return {
    transfersExpired: expired.modifiedCount,
    transfersAbandoned: abandoned.modifiedCount,
    transfersPurged: purged,
    transferQuarantinePurged: quarantinePurged,
  };
}
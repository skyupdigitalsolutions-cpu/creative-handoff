// File: src/lib/scanner/index.ts

import { cfg } from '../../config/cfg.service.js';
import { env } from '../../config/env.js';
import { logger } from '../logger.js';
import { getObjectStream } from '../storage/index.js';

import { scanStream, type ClamdVerdict } from './clamd.js';

export { ScannerUnavailableError, type ClamdVerdict } from './clamd.js';

/**
 * Tiered malware scanning (P-22). ClamAV can't scan more than 2 GB at once (clamd.conf), while
 * plans allow files up to CFG-25, so:
 *
 *   Tier 1  file ≤ CLAMAV_STREAM_MAX_MB            whole file streamed to clamd
 *   Tier 2  video above that limit                 scanned in overlapping segments; any
 *                                                  detection blocks the file
 *   Tier 3  any other type above that limit        "too_large" → Scan failed, never clean
 *                                                  (BR-22.2)
 *
 * Archives and documents must be scanned whole for ClamAV to look inside them, which is why
 * only video gets segment scanning.
 */

const MiB = 1024 * 1024;
const SEGMENTABLE = new Set(['mp4', 'mov', 'webm']);

export interface ScanTarget {
  key: string;
  sizeBytes: number;
  extension: string;
  /** Where the object is now; "quarantine" only when re-running after a crash (P-22). */
  bucket?: 'main' | 'quarantine';
}

let warnedSkip = false;

export function streamLimitBytes(): number {
  return env.CLAMAV_STREAM_MAX_MB * MiB;
}

/**
 * Largest file of this type that can be scanned (project decision, Week 2 Day 4): videos are
 * scanned in overlapping parts, so any size works; everything else must fit one ClamAV stream
 * (2 GB), so uploads of bigger ones are refused before they start instead of ending Scan failed.
 */
export function maxScannableBytes(extension: string): number {
  if (SEGMENTABLE.has(extension)) return Number.POSITIVE_INFINITY;
  return (env.UPLOAD_NON_VIDEO_MAX_MB ?? env.CLAMAV_STREAM_MAX_MB) * MiB;
}

async function scanRange(target: ScanTarget, start?: number, end?: number): Promise<ClamdVerdict> {
  const input = await getObjectStream(target.key, {
    bucket: target.bucket ?? 'main',
    ...(start !== undefined ? { start, end } : {}),
  });
  return scanStream(input, {
    host: env.CLAMAV_HOST,
    port: env.CLAMAV_PORT,
    timeoutMs: cfg.get('CFG-32') * 1000,
  });
}

export async function scanStoredObject(target: ScanTarget): Promise<ClamdVerdict> {
  if (env.MALWARE_SCANNER === 'skip') {
    if (!warnedSkip) {
      logger.warn('MALWARE_SCANNER=skip: files are NOT being checked for malware');
      warnedSkip = true;
    }
    return { kind: 'clean' };
  }

  const limit = streamLimitBytes();
  if (target.sizeBytes <= limit) return scanRange(target);
  if (!SEGMENTABLE.has(target.extension)) return { kind: 'too_large' };

  // Overlap so a signature straddling a boundary is still seen whole in one segment.
  const overlap = Math.min(MiB, Math.floor(limit / 4));
  let start = 0;
  for (;;) {
    const end = Math.min(start + limit - 1, target.sizeBytes - 1);
    const verdict = await scanRange(target, start, end);
    if (verdict.kind !== 'clean') return verdict;
    if (end >= target.sizeBytes - 1) return { kind: 'clean' };
    start = end + 1 - overlap;
  }
}
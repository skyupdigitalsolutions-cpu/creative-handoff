// File: src/workers/scan.worker.ts

import type { Worker } from 'bullmq';

import { cfg } from '../config/cfg.service.js';
import { finalizeScanFailure, runScanJob } from '../modules/assets/processing.service.js';
import { QUEUE_NAMES } from '../queues/names.js';

import { createVersionWorker } from './version-worker.js';

/**
 * Malware scan queue (P-22 steps 1–4). Each upload or new version is scanned once; clean files
 * move on to the preview queue, infected ones are quarantined and Blocked.
 */
export function createScanWorker(): Worker {
  return createVersionWorker({
    queue: QUEUE_NAMES.malwareScan,
    label: 'Malware scan',
    concurrency: 2,
    // The scanner has its own CFG-32 timeout; this outer limit only catches storage stalls.
    timeLimitMs: () => (cfg.get('CFG-32') + 120) * 1000,
    run: runScanJob,
    finalize: finalizeScanFailure,
  });
}
// File: src/workers/transfer-scan.worker.ts

import type { Worker } from 'bullmq';

import { cfg } from '../config/cfg.service.js';
import {
  finalizeTransferScanFailure,
  runTransferScanJob,
  type TransferScanJobData,
} from '../modules/transfers/transfer-scan.service.js';
import { QUEUE_NAMES } from '../queues/names.js';

import { createVersionWorker } from './version-worker.js';

/** Public transfer files (P-48 step 4): malware scan only, same retries as P-22. */
export function createTransferScanWorker(): Worker {
  return createVersionWorker<TransferScanJobData, Awaited<ReturnType<typeof runTransferScanJob>>>({
    queue: QUEUE_NAMES.transferScan,
    label: 'Transfer scan',
    concurrency: 2,
    timeLimitMs: () => (cfg.get('CFG-32') + 120) * 1000,
    run: runTransferScanJob,
    finalize: finalizeTransferScanFailure,
  });
}
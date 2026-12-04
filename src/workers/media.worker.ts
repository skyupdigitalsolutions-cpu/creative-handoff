// File: src/workers/media.worker.ts

import type { Worker } from 'bullmq';

import { cfg } from '../config/cfg.service.js';
import { finalizeMediaFailure, runMediaJob } from '../modules/assets/processing.service.js';
import { QUEUE_NAMES } from '../queues/names.js';

import { createVersionWorker } from './version-worker.js';

/**
 * Preview queue (P-22 steps 5–7): thumbnails and previews for images and PDFs, a poster frame
 * for videos. No transcoding: videos play from the original file.
 */
export function createMediaWorker(): Worker {
  return createVersionWorker({
    queue: QUEUE_NAMES.mediaProcessing,
    label: 'Preview',
    concurrency: 2,
    timeLimitMs: () => cfg.get('CFG-34') * 1000,
    run: runMediaJob,
    finalize: finalizeMediaFailure,
  });
}
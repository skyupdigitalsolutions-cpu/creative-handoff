// File: src/workers/cleanup.worker.ts

import { Worker } from 'bullmq';

import { cfg } from '../config/cfg.service.js';
import { logger } from '../lib/logger.js';
import { purgeQuarantinedFiles, sweepStalledVersions } from '../modules/assets/processing.service.js';
import { deleteProjectFolders } from '../modules/folders/folder.service.js';
import { purgeExpiredProjects } from '../modules/projects/index.js';
import { expireStaleUploads } from '../modules/uploads/index.js';
import { BULL_PREFIX, bullConnection } from '../queues/connection.js';
import { QUEUE_NAMES } from '../queues/names.js';
import { getQueue } from '../queues/queues.js';

/**
 * Clean-up queue, run every CFG-77 (60 minutes): expired upload sessions (BR-21.6), the Trash
 * purge, stuck scan/preview jobs (AC-22.3) and blocked files past CFG-36; expired transfers and
 * grace-period ends are added in Weeks 2–4.
 */

const SCHEDULER_ID = 'cleanup-every-interval';

/** One clean-up pass. Exported so tests can run it directly. */
export async function runCleanup(now = new Date()): Promise<{
  uploadsExpired: number;
  projectsPurged: number;
  versionsRequeued: number;
  versionsFinalized: number;
  quarantinePurged: number;
}> {
  const uploadsExpired = await expireStaleUploads(now);
  const projectsPurged = await purgeExpiredProjects(now, deleteProjectFolders);
  const stalled = await sweepStalledVersions(now);
  const quarantinePurged = await purgeQuarantinedFiles(now);
  return {
    uploadsExpired,
    projectsPurged,
    versionsRequeued: stalled.requeued,
    versionsFinalized: stalled.finalized,
    quarantinePurged,
  };
}

/** Registers (or updates) the repeating clean-up job. Safe to call on every worker start. */
export async function scheduleCleanup(): Promise<void> {
  await getQueue(QUEUE_NAMES.cleanup).upsertJobScheduler(
    SCHEDULER_ID,
    { every: cfg.get('CFG-77') * 1000 },
    { name: 'cleanup', opts: { removeOnComplete: 50, removeOnFail: 100 } },
  );
}

export function createCleanupWorker(): Worker {
  const worker = new Worker(
    QUEUE_NAMES.cleanup,
    async () => {
      const result = await runCleanup();
      if (Object.values(result).some((n) => n > 0)) logger.info(result, 'Clean-up finished');
      return result;
    },
    { connection: bullConnection, prefix: BULL_PREFIX, concurrency: 1 },
  );
  worker.on('failed', (job, error) => logger.error({ jobId: job?.id, err: error }, 'Clean-up job failed'));
  return worker;
}
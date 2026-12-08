// File: src/workers/cleanup.worker.ts

import { Worker } from 'bullmq';

import { cfg } from '../config/cfg.service.js';
import { logger } from '../lib/logger.js';
import { purgeExpiredAssets, purgeProjectAssets } from '../modules/assets/asset-trash.service.js';
import { purgeQuarantinedFiles, sweepStalledVersions } from '../modules/assets/processing.service.js';
import { deleteProjectFolders } from '../modules/folders/folder.service.js';
import { expireReviewLinks } from '../modules/review-links/review-link-state.service.js';
import { cleanUpTransfers, type TransferCleanup } from '../modules/transfers/transfer-scan.service.js';
import { purgeExpiredProjects } from '../modules/projects/index.js';
import { expireStaleUploads } from '../modules/uploads/index.js';
import { BULL_PREFIX, bullConnection } from '../queues/connection.js';
import { QUEUE_NAMES } from '../queues/names.js';
import { getQueue } from '../queues/queues.js';

/**
 * Clean-up queue, run every CFG-77 (60 minutes): expired upload sessions (BR-21.6), the Trash
 * purge of projects and assets with their files (P-20, P-28), stuck scan/preview jobs (AC-22.3)
 * blocked files past CFG-36, public transfers (abandoned, expired, purge, P-48/P-49) and review
 * links past their expiry (§4.8, with review states updated);
 * grace-period ends are added in Week 4.
 */

const SCHEDULER_ID = 'cleanup-every-interval';

/** One clean-up pass. Exported so tests can run it directly. */
export async function runCleanup(now = new Date()): Promise<
  {
    uploadsExpired: number;
    projectsPurged: number;
    assetsPurged: number;
    versionsRequeued: number;
    versionsFinalized: number;
    quarantinePurged: number;
    reviewLinksExpired: number;
  } & TransferCleanup
> {
  const uploadsExpired = await expireStaleUploads(now);
  const projectsPurged = await purgeExpiredProjects(now, async (workspaceId, projectId) => {
    await purgeProjectAssets(workspaceId, projectId);
    await deleteProjectFolders(workspaceId, projectId);
  });
  const assetsPurged = await purgeExpiredAssets(now);
  const stalled = await sweepStalledVersions(now);
  const quarantinePurged = await purgeQuarantinedFiles(now);
  const transfers = await cleanUpTransfers(now);
  const reviewLinksExpired = await expireReviewLinks(now);
  return {
    uploadsExpired,
    projectsPurged,
    assetsPurged,
    versionsRequeued: stalled.requeued,
    versionsFinalized: stalled.finalized,
    quarantinePurged,
    reviewLinksExpired,
    ...transfers,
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
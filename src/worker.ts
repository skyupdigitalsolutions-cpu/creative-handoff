// File: src/worker.ts

import type { Worker } from 'bullmq';

import { cfg } from './config/cfg.service.js';
import { connectDatabase, disconnectDatabase } from './database/connection.js';
import { logger } from './lib/logger.js';
import { connectRedis, disconnectRedis } from './lib/redis.js';
import { closeQueues } from './queues/queues.js';
import { createCleanupWorker, scheduleCleanup } from './workers/cleanup.worker.js';
import { createNotificationsWorker } from './workers/notifications.worker.js';
import { startOutboxRelay } from './workers/outbox-relay.js';

/**
 * Background worker process (PRD §13). Run it next to the API:
 *   npm run dev:worker          (development)
 *   node dist/worker.js         (production, same Docker image as the API)
 *
 * Runs the outbox relay, the notifications worker and the clean-up worker (Trash purge every
 * CFG-77). Media, scan, export and link-expiry workers are added in Weeks 2–4.
 */

const SHUTDOWN_TIMEOUT_MS = 15_000;

async function start() {
  await connectDatabase();
  await connectRedis();
  await cfg.start();

  const relay = startOutboxRelay();
  const workers: Worker[] = [createNotificationsWorker(), createCleanupWorker()];
  await scheduleCleanup();

  logger.info({ workers: workers.map((w) => w.name) }, 'Worker started');
  return { relay, workers };
}

start()
  .then(({ relay, workers }) => {
    let shuttingDown = false;
    const shutdown = (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info({ signal }, 'Worker shutting down');

      const force = setTimeout(() => {
        logger.error('Forced worker shutdown after timeout');
        process.exit(1);
      }, SHUTDOWN_TIMEOUT_MS);
      force.unref();

      // Finish in-flight jobs, then close connections.
      void (async () => {
        await relay.stop();
        await Promise.allSettled(workers.map((w) => w.close()));
        await closeQueues();
        cfg.stop();
        await Promise.allSettled([disconnectRedis(), disconnectDatabase()]);
        logger.info('Worker shutdown complete');
        process.exit(0);
      })();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  })
  .catch((error: unknown) => {
    logger.fatal({ err: error }, 'Worker failed to start');
    process.exit(1);
  });

process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'Unhandled promise rejection in worker');
  process.exit(1);
});
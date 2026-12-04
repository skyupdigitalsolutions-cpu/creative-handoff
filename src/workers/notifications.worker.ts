// File: src/workers/notifications.worker.ts

import { Worker, type Job } from 'bullmq';

import { cfg } from '../config/cfg.service.js';
import { sendEmail, type EmailMessage } from '../lib/email/index.js';
import { logger } from '../lib/logger.js';
import { BULL_PREFIX, bullConnection } from '../queues/connection.js';
import { QUEUE_NAMES } from '../queues/names.js';

/**
 * Notifications queue: emails now; in-app notifications arrive in Week 4 (P-50).
 * Retries follow CFG-65 (3 retries after 1, 5 and 30 minutes; attempts are set per job in
 * outbox.events.ts). After that the job is failed and kept 7 days for troubleshooting.
 */
async function processJob(job: Job): Promise<void> {
  switch (job.name) {
    case 'email.send': {
      const message = job.data as EmailMessage;
      await sendEmail(message);
      logger.info({ jobId: job.id, tag: message.tag, attempt: job.attemptsMade + 1 }, 'Email sent');
      return;
    }
    default:
      throw new Error(`Unknown notifications job: ${job.name}`);
  }
}

export function createNotificationsWorker(): Worker {
  const retries = cfg.get('CFG-65');
  const worker = new Worker(QUEUE_NAMES.notifications, processJob, {
    connection: bullConnection,
    prefix: BULL_PREFIX,
    concurrency: 5,
    settings: {
      backoffStrategy: (attemptsMade: number) => (retries.delaysSec[attemptsMade - 1] ?? 1800) * 1000,
    },
  });

  worker.on('failed', (job, error) => {
    if (!job) return;
    logger.warn({ jobId: job.id, name: job.name, attemptsMade: job.attemptsMade, err: error }, 'Job failed');
  });
  return worker;
}

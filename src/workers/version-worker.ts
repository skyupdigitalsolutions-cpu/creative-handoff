// File: src/workers/version-worker.ts

import { Worker, type Job } from 'bullmq';

import { cfg } from '../config/cfg.service.js';
import { logger } from '../lib/logger.js';
import { BULL_PREFIX, bullConnection } from '../queues/connection.js';
import type { QueueName } from '../queues/names.js';
import type { VersionJobData } from '../queues/version-jobs.js';

/**
 * Shared set-up for the scan and preview workers (P-22):
 *  - retries after CFG-33 delays (1, 5 and 15 minutes);
 *  - the job knows when it is on its last attempt, so it can record the final state itself;
 *  - a time limit per attempt, so a stuck job is retried instead of hanging forever;
 *  - if the last attempt still ends with an error, `finalize` records the final state.
 */

interface VersionWorkerOptions<R> {
  queue: QueueName;
  label: string;
  concurrency: number;
  timeLimitMs: () => number;
  run: (data: VersionJobData, options: { final: boolean }) => Promise<R>;
  finalize: (data: VersionJobData, reason: string) => Promise<void>;
}

export class JobTimeLimitError extends Error {
  constructor(ms: number) {
    super(`Job took longer than ${Math.round(ms / 1000)} seconds`);
    this.name = 'JobTimeLimitError';
  }
}

function withTimeLimit<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new JobTimeLimitError(ms)), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

const isLastAttempt = (job: Job) => job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

export function createVersionWorker<R>(options: VersionWorkerOptions<R>): Worker {
  const worker = new Worker(
    options.queue,
    async (job: Job<VersionJobData>) => {
      const final = isLastAttempt(job);
      const result = await withTimeLimit(options.run(job.data, { final }), options.timeLimitMs());
      logger.info({ jobId: job.id, attempt: job.attemptsMade + 1, result }, `${options.label} finished`);
      return result;
    },
    {
      connection: bullConnection,
      prefix: BULL_PREFIX,
      concurrency: options.concurrency,
      // Rendering a large PDF can keep the event loop busy for a while; don't lose the lock.
      lockDuration: 120_000,
      settings: {
        backoffStrategy: (attemptsMade: number) => {
          const delays = cfg.get('CFG-33').delaysSec;
          return (delays[attemptsMade - 1] ?? delays.at(-1) ?? 900) * 1000;
        },
      },
    },
  );

  worker.on('failed', (job, error) => {
    if (!job) return;
    const final = job.attemptsMade >= (job.opts.attempts ?? 1);
    logger.warn(
      { jobId: job.id, attemptsMade: job.attemptsMade, final, err: error },
      `${options.label} failed`,
    );
    if (!final) return;
    options.finalize(job.data, error.message || 'job_failed').catch((finalizeError: unknown) => {
      // The stalled-version sweep in the clean-up job picks it up later.
      logger.error({ jobId: job.id, err: finalizeError }, `${options.label}: could not record final state`);
    });
  });
  return worker;
}
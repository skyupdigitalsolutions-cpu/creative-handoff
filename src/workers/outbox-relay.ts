// File: src/workers/outbox-relay.ts

import type { JobsOptions } from 'bullmq';

import { logger } from '../lib/logger.js';
import { OUTBOX_ROUTES } from '../modules/outbox/outbox.events.js';
import { OutboxEvent } from '../modules/outbox/outbox.model.js';
import type { QueueName } from '../queues/names.js';
import { getQueue } from '../queues/queues.js';

/**
 * Moves outbox events into BullMQ queues.
 *
 * Several worker processes can run this safely: each event is claimed with an atomic
 * pending → processing update. The BullMQ job ID is the outbox event ID, so even a retried
 * hand-off never creates the same job twice. Events stuck in "processing" (a worker died
 * mid-way) go back to pending after STALE_AFTER_MS.
 */

const BATCH_SIZE = 50;
const STALE_AFTER_MS = 5 * 60_000;
const MAX_ATTEMPTS = 10;
const RETRY_DELAYS_SEC = [5, 30, 120, 600];

/** Claims and dispatches due events once. Returns how many were dispatched. */
export async function relayOutboxOnce(): Promise<number> {
  const now = new Date();
  await OutboxEvent.updateMany(
    { state: 'processing', lockedAt: { $lt: new Date(now.getTime() - STALE_AFTER_MS) } },
    { $set: { state: 'pending', lockedAt: null } },
  );

  let dispatched = 0;
  for (let i = 0; i < BATCH_SIZE; i += 1) {
    const event = await OutboxEvent.findOneAndUpdate(
      { state: 'pending', availableAt: { $lte: now } },
      { $set: { state: 'processing', lockedAt: new Date() }, $inc: { attempts: 1 } },
      { sort: { availableAt: 1 }, returnDocument: 'after' },
    ).lean();
    if (!event) break;

    try {
      const type = event.type;
      const route = OUTBOX_ROUTES[type] as {
        queue: QueueName;
        jobId?: (payload: unknown) => string;
        jobOptions: () => JobsOptions;
      };
      const jobId = route.jobId ? route.jobId(event.payload) : event._id;
      await getQueue(route.queue).add(type, event.payload, { ...route.jobOptions(), jobId });
      await OutboxEvent.updateOne(
        { _id: event._id },
        { $set: { state: 'dispatched', dispatchedAt: new Date(), lockedAt: null, lastError: null } },
      );
      dispatched += 1;
    } catch (error) {
      const attempts = event.attempts;
      const failed = attempts >= MAX_ATTEMPTS;
      const delaySec = RETRY_DELAYS_SEC[Math.min(attempts - 1, RETRY_DELAYS_SEC.length - 1)] ?? 600;
      await OutboxEvent.updateOne(
        { _id: event._id },
        {
          $set: {
            state: failed ? 'failed' : 'pending',
            lockedAt: null,
            availableAt: new Date(Date.now() + delaySec * 1000),
            lastError: error instanceof Error ? error.message.slice(0, 500) : 'Unknown error',
          },
        },
      );
      logger.error({ err: error, outboxId: event._id, attempts, failed }, 'Outbox dispatch failed');
    }
  }
  return dispatched;
}

/** Polls the outbox every `intervalMs` until stopped. */
export function startOutboxRelay(intervalMs = 1000): { stop: () => Promise<void> } {
  let running = true;
  let current: Promise<void> = Promise.resolve();

  const loop = async () => {
    while (running) {
      try {
        const count = await relayOutboxOnce();
        if (count > 0) logger.debug({ count }, 'Outbox events dispatched');
      } catch (error) {
        logger.error({ err: error }, 'Outbox relay error');
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  };
  current = loop();

  return {
    stop: async () => {
      running = false;
      await current;
    },
  };
}
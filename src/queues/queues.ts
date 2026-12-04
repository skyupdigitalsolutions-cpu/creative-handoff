// File: src/queues/queues.ts

import { Queue } from 'bullmq';

import { BULL_PREFIX, bullConnection } from './connection.js';
import type { QueueName } from './names.js';

const queues = new Map<QueueName, Queue>();

/** Shared Queue instance per name (producers). Workers create their own Worker instances. */
export function getQueue(name: QueueName): Queue {
  let queue = queues.get(name);
  if (!queue) {
    queue = new Queue(name, {
      connection: bullConnection,
      prefix: BULL_PREFIX,
      defaultJobOptions: {
        removeOnComplete: { age: 24 * 3600, count: 1000 },
        removeOnFail: { age: 7 * 24 * 3600 },
      },
    });
    queues.set(name, queue);
  }
  return queue;
}

export async function closeQueues(): Promise<void> {
  await Promise.allSettled([...queues.values()].map((q) => q.close()));
  queues.clear();
}

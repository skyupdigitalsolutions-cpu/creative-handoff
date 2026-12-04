// File: src/queues/names.ts

/** BullMQ queues (PRD §13). One worker process consumes all of them (src/worker.ts). */
export const QUEUE_NAMES = {
  notifications: 'notifications',
  mediaProcessing: 'media-processing',
  malwareScan: 'malware-scan',
  exports: 'exports',
  linkExpiry: 'link-expiry',
  cleanup: 'cleanup',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];
// File: src/queues/names.ts

/** BullMQ queues (PRD §13). One worker process consumes all of them (src/worker.ts). */
export const QUEUE_NAMES = {
  notifications: 'notifications',
  mediaProcessing: 'media-processing',
  malwareScan: 'malware-scan',
  /** Public Quick Transfer files (P-48 step 4): scan only, no previews. */
  transferScan: 'transfer-scan',
  exports: 'exports',
  linkExpiry: 'link-expiry',
  cleanup: 'cleanup',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/**
 * One job per version and job type (BR-23.1): a double click or a re-sent event can never queue
 * the same work twice. BullMQ doesn't allow ":" in custom IDs, hence "-".
 */
export function versionJobId(versionId: string, kind: 'scan' | 'process'): string {
  return `${versionId}-${kind}`;
}

/** One scan job per transfer file. */
export function transferFileJobId(transferId: string, fileId: string): string {
  return `${transferId}-${fileId}`;
}
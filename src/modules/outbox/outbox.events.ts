// File: src/modules/outbox/outbox.events.ts

import type { JobsOptions } from 'bullmq';

import { cfg } from '../../config/cfg.service.js';
import type { EmailMessage } from '../../lib/email/index.js';
import { QUEUE_NAMES, transferFileJobId, versionJobId, type QueueName } from '../../queues/names.js';

/**
 * Outbox event types, their payloads, and where each is delivered.
 * Later modules add events here: 'notification.create', 'export.run', 'asset.scan', …
 */
export interface OutboxEventPayloads {
  'email.send': EmailMessage;
  /** A new version was stored: run the malware scan (P-22). */
  'asset.scan': { workspaceId: string; assetId: string; versionId: string };
  /** A public transfer file finished uploading: scan it (P-48 step 4). */
  'transfer.scan': { transferId: string; fileId: string };
}

export type OutboxEventType = keyof OutboxEventPayloads;

interface OutboxRoute<T extends OutboxEventType = OutboxEventType> {
  queue: QueueName;
  /** Fixed job ID, so the same work is never queued twice (BR-23.1). Default: the outbox event ID. */
  jobId?: (payload: OutboxEventPayloads[T]) => string;
  /** BullMQ job options (retries, backoff). Read at dispatch time so CFG changes apply. */
  jobOptions: () => JobsOptions;
}

export const OUTBOX_ROUTES: { [T in OutboxEventType]: OutboxRoute<T> } = {
  'email.send': {
    queue: QUEUE_NAMES.notifications,
    // First try + CFG-65 retries (after 1, 5 and 30 minutes; delays set in the worker).
    jobOptions: () => ({ attempts: cfg.get('CFG-65').count + 1, backoff: { type: 'custom' } }),
  },
  'asset.scan': {
    queue: QUEUE_NAMES.malwareScan,
    jobId: (payload) => versionJobId(payload.versionId, 'scan'),
    // First try + CFG-33 retries (after 1, 5 and 15 minutes; delays set in the scan worker).
    jobOptions: () => ({ attempts: cfg.get('CFG-33').count + 1, backoff: { type: 'custom' } }),
  },
  'transfer.scan': {
    queue: QUEUE_NAMES.transferScan,
    jobId: (payload) => transferFileJobId(payload.transferId, payload.fileId),
    jobOptions: () => ({ attempts: cfg.get('CFG-33').count + 1, backoff: { type: 'custom' } }),
  },
};

export const OUTBOX_EVENT_TYPES = Object.keys(OUTBOX_ROUTES) as OutboxEventType[];
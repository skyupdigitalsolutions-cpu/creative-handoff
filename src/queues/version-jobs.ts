// File: src/queues/version-jobs.ts

import type { JobsOptions } from 'bullmq';

import { cfg } from '../config/cfg.service.js';

import { QUEUE_NAMES, versionJobId } from './names.js';
import { getQueue } from './queues.js';

/** Data carried by scan and preview jobs. */
export interface VersionJobData {
  workspaceId: string;
  assetId: string;
  versionId: string;
}

export type VersionJobKind = 'scan' | 'process';

const ACTIVE_STATES = new Set(['active', 'waiting', 'delayed', 'prioritized', 'waiting-children']);

const queueFor = (kind: VersionJobKind) =>
  getQueue(kind === 'scan' ? QUEUE_NAMES.malwareScan : QUEUE_NAMES.mediaProcessing);

export const jobNameFor = (kind: VersionJobKind) => (kind === 'scan' ? 'asset.scan' : 'asset.process');

/** First try + CFG-33 retries (after 1, 5 and 15 minutes; delays set in the workers). */
export function versionJobOptions(): JobsOptions {
  return { attempts: cfg.get('CFG-33').count + 1, backoff: { type: 'custom' } };
}

/**
 * Queues one scan or preview job for a version (BR-23.1). If one is already waiting or
 * running nothing new is queued; an old finished job with the same ID is cleared first so a
 * retry can run again.
 */
export async function enqueueVersionJob(
  kind: VersionJobKind,
  data: VersionJobData,
): Promise<'queued' | 'already_queued'> {
  const queue = queueFor(kind);
  const jobId = versionJobId(data.versionId, kind);
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (ACTIVE_STATES.has(state)) return 'already_queued';
    await existing.remove();
  }
  await queue.add(jobNameFor(kind), data, { ...versionJobOptions(), jobId });
  return 'queued';
}

/** Current queue state of a version's job, or "missing" (used by the stalled-job sweep). */
export async function versionJobState(kind: VersionJobKind, versionId: string): Promise<string> {
  const job = await queueFor(kind).getJob(versionJobId(versionId, kind));
  return job ? await job.getState() : 'missing';
}

export const isActiveJobState = (state: string) => ACTIVE_STATES.has(state);
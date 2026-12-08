// File: tests/helpers/assets.ts

import type { Express } from 'express';
import request from 'supertest';

import { AssetVersion } from '../../src/modules/assets/asset-version.model.js';
import { runMediaJob, runScanJob } from '../../src/modules/assets/processing.service.js';
import { Workspace } from '../../src/modules/workspaces/workspace.model.js';
import type { VersionJobData } from '../../src/queues/version-jobs.js';

import type { TestUser } from './factories.js';

/**
 * Uploads a file through the real API (P-21): start, PUT each part to storage, complete.
 * Returns the IDs the scan and preview jobs use.
 */
export async function uploadAsset(
  app: Express,
  base: string,
  user: TestUser,
  projectId: string,
  fileName: string,
  bytes: Buffer,
  folderId?: string,
): Promise<VersionJobData> {
  const workspace = await Workspace.findOne({ slug: base.split('/').pop() }).lean();
  if (!workspace) throw new Error(`No workspace for ${base}`);
  const started = await request(app)
    .post(`${base}/uploads`)
    .set(user.auth)
    .send({ projectId, fileName, sizeBytes: bytes.length, ...(folderId ? { folderId } : {}) });
  if (started.status !== 201) throw new Error(JSON.stringify(started.body));
  const { session, parts } = started.body as {
    session: { sessionId: string; partSize: number };
    parts: { partNumber: number; url: string }[];
  };
  for (const part of parts) {
    const body = bytes.subarray((part.partNumber - 1) * session.partSize, part.partNumber * session.partSize);
    const res = await fetch(part.url, { method: 'PUT', body });
    if (!res.ok) throw new Error(`Part upload failed: ${res.status}`);
  }
  const done = await request(app).post(`${base}/uploads/${session.sessionId}/complete`).set(user.auth);
  if (done.status !== 200) throw new Error(JSON.stringify(done.body));
  return {
    workspaceId: workspace._id,
    assetId: done.body.asset.id as string,
    versionId: done.body.version.id as string,
  };
}

/** Scan, then make previews, the way the two workers do. */
export async function processVersion(data: VersionJobData) {
  const scan = await runScanJob(data, { final: false });
  const media = scan === 'clean' ? await runMediaJob(data, { final: false }) : null;
  const version = await AssetVersion.findOne({ workspaceId: data.workspaceId, _id: data.versionId }).lean();
  return { scan, media, version };
}
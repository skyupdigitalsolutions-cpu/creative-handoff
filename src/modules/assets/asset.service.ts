// File: src/modules/assets/asset.service.ts

import type { ClientSession } from 'mongoose';

import type { ProcessingState } from '../../shared/enums/index.js';

import { AssetVersion } from './asset-version.model.js';
import { Asset } from './asset.model.js';

/**
 * Asset functions other modules use. Uploads create assets and versions here (P-21); the
 * library, details and versions endpoints arrive on Week 2 Day 4 and in Week 3.
 */

export interface StoredFile {
  workspaceId: string;
  projectId: string;
  folderId: string | null;
  assetId: string;
  fileName: string;
  fileType: string;
  contentType: string;
  sizeBytes: number;
  storageKey: string;
  storageETag: string | null;
  uploadedBy: string;
}

export interface CreatedAsset {
  asset: { id: string; name: string; projectId: string; folderId: string | null };
  version: { id: string; number: number; processingState: ProcessingState };
}

/** "banner_v1.final.png" → "banner_v1.final" (P-21 step 8). */
export function assetNameFromFile(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const base = (dot > 0 ? fileName.slice(0, dot) : fileName).trim();
  return (base || fileName).slice(0, 200);
}

/** Creates the Asset (Active) and Version 1 (Uploaded) inside the caller's transaction. */
export async function createAssetWithFirstVersion(
  file: StoredFile,
  session: ClientSession,
): Promise<CreatedAsset> {
  const [version] = await AssetVersion.create(
    [
      {
        workspaceId: file.workspaceId,
        assetId: file.assetId,
        projectId: file.projectId,
        number: 1,
        fileName: file.fileName,
        fileType: file.fileType,
        contentType: file.contentType,
        sizeBytes: file.sizeBytes,
        storageKey: file.storageKey,
        storageETag: file.storageETag,
        processingState: 'uploaded',
        countedBytes: file.sizeBytes,
        uploadedBy: file.uploadedBy,
      },
    ],
    { session },
  );
  if (!version) throw new Error('Version was not created');

  const [asset] = await Asset.create(
    [
      {
        _id: file.assetId,
        workspaceId: file.workspaceId,
        projectId: file.projectId,
        folderId: file.folderId,
        name: assetNameFromFile(file.fileName),
        latestVersionId: version._id,
        latestVersionNumber: 1,
        createdBy: file.uploadedBy,
      },
    ],
    { session },
  );
  if (!asset) throw new Error('Asset was not created');

  return {
    asset: { id: asset._id, name: asset.name, projectId: asset.projectId, folderId: asset.folderId ?? null },
    version: { id: version._id, number: version.number, processingState: version.processingState },
  };
}

/** Version summary for an already-completed upload (idempotent completion). */
export async function getVersionSummary(
  workspaceId: string,
  versionId: string,
): Promise<{ id: string; number: number; processingState: ProcessingState } | null> {
  const version = await AssetVersion.findOne({ workspaceId, _id: versionId }).lean();
  return version
    ? { id: version._id, number: version.number, processingState: version.processingState }
    : null;
}
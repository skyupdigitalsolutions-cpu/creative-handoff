// File: src/modules/assets/asset.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { revisionPlugin } from '../../database/plugins/revision.plugin.js';
import { softDeletePlugin } from '../../database/plugins/soft-delete.plugin.js';
import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';
import { ASSET_STATES, FILE_KINDS, PROCESSING_STATES, REVIEW_STATES } from '../../shared/enums/index.js';

/**
 * Asset (BPD §4.1): one creative in a project, with numbered versions. Created by the first
 * completed upload (P-21). Details (P-25) and UTM (P-30) fields arrive in Week 3.
 *
 * `currentVersionId` follows the current-version rule (BPD §4.6): the highest-numbered
 * version that is Available (with or without preview). Until one is, it stays null and the
 * asset shows its newest version's processing state.
 *
 * Library fields (P-24) copied from the newest version so the list can filter, sort and page
 * in one query: `fileKind`, `latestProcessingState`, `reviewState` (of the current version),
 * `fileNames` (every version's original file name, for search) and `nameKey` (lower-case name,
 * for the A–Z sort).
 */
const AssetSchema = new Schema(
  {
    _id: idField('ast'),
    workspaceId: { type: String, required: true, immutable: true },
    projectId: { type: String, required: true },
    folderId: { type: String, default: null },
    name: { type: String, required: true, trim: true },
    nameKey: { type: String, required: true },
    fileKind: { type: String, enum: FILE_KINDS, required: true, default: 'source' },
    fileNames: { type: [{ type: String }], default: [] },
    latestProcessingState: { type: String, enum: PROCESSING_STATES, default: 'uploaded' },
    /** The current version's review state (§4.7): the library badge and filter (AC-24.1). */
    reviewState: { type: String, enum: REVIEW_STATES, default: 'not_in_review' },
    tagIds: { type: [{ type: String }], default: [] },
    currentVersionId: { type: String, default: null },
    latestVersionId: { type: String, default: null },
    latestVersionNumber: { type: Number, default: 0 },
    state: { type: String, enum: ASSET_STATES, default: 'active', required: true },
    createdBy: { type: String, required: true },
    trashedAt: { type: Date, default: null },
    trashedBy: { type: String, default: null },
    previousState: { type: String, default: null },
    rev: { type: Number, default: 0, min: 0 },
  },
  { ...baseSchemaOptions, collection: 'assets' },
);

AssetSchema.plugin(tenantPlugin, { index: false });
AssetSchema.plugin(revisionPlugin);
AssetSchema.plugin(softDeletePlugin);

// PRD §12: assets: workspaceId; projectId; workspaceId + createdAt; workspaceId + status.
AssetSchema.index({ workspaceId: 1, projectId: 1, state: 1, createdAt: -1 });
AssetSchema.index({ workspaceId: 1, createdAt: -1 });
AssetSchema.index({ workspaceId: 1, state: 1 });
AssetSchema.index({ workspaceId: 1, projectId: 1, folderId: 1 });
AssetSchema.index({ workspaceId: 1, tagIds: 1 });
// Library sorts within a project (P-24 step 5); the default "Newest first" uses the first index.
AssetSchema.index({ workspaceId: 1, projectId: 1, state: 1, nameKey: 1, _id: 1 });
AssetSchema.index({ workspaceId: 1, projectId: 1, state: 1, updatedAt: -1, _id: -1 });
// Trash purge (P-28 step 4).
AssetSchema.index({ state: 1, trashedAt: 1 }, { partialFilterExpression: { state: 'in_trash' } });

export type AssetDoc = InferSchemaType<typeof AssetSchema> & { _id: string };

export const Asset = model('Asset', AssetSchema);
// File: src/modules/assets/asset.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { revisionPlugin } from '../../database/plugins/revision.plugin.js';
import { softDeletePlugin } from '../../database/plugins/soft-delete.plugin.js';
import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';
import { ASSET_STATES } from '../../shared/enums/index.js';

/**
 * Asset (BPD §4.1): one creative in a project, with numbered versions. Created by the first
 * completed upload (P-21). Details (P-25) and UTM (P-30) fields arrive in Week 3.
 *
 * `currentVersionId` follows the current-version rule (BPD §4.6): the highest-numbered
 * version that is Available (with or without preview). Until one is, it stays null and the
 * asset shows its newest version's processing state.
 */
const AssetSchema = new Schema(
  {
    _id: idField('ast'),
    workspaceId: { type: String, required: true, immutable: true },
    projectId: { type: String, required: true },
    folderId: { type: String, default: null },
    name: { type: String, required: true, trim: true },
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

export type AssetDoc = InferSchemaType<typeof AssetSchema> & { _id: string };

export const Asset = model('Asset', AssetSchema);

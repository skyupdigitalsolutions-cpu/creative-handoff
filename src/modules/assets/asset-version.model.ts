// File: src/modules/assets/asset-version.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';
import { PROCESSING_STATES, REVIEW_STATES } from '../../shared/enums/index.js';

/**
 * Asset version (BPD §4.1). Immutable once stored (BR-21.5): the original file never changes.
 * Processing state (§4.6) moves through scanning and preview generation; review state (§4.7)
 * is recalculated by the server after decisions and link changes (Week 3).
 */
const AssetVersionSchema = new Schema(
  {
    _id: idField('ver'),
    workspaceId: { type: String, required: true, immutable: true },
    assetId: { type: String, required: true, immutable: true },
    projectId: { type: String, required: true },
    number: { type: Number, required: true, immutable: true, min: 1 },
    /** Original file name: shown in the UI and used only in download headers (BR-21.4). */
    fileName: { type: String, required: true },
    fileType: { type: String, required: true },
    contentType: { type: String, required: true },
    sizeBytes: { type: Number, required: true, min: 1 },
    storageKey: { type: String, required: true, immutable: true },
    storageETag: { type: String, default: null },
    processingState: { type: String, enum: PROCESSING_STATES, default: 'uploaded', required: true },
    processingError: { type: String, default: null },
    previewKeys: {
      thumbnail: { type: String, default: null },
      preview: { type: String, default: null },
      poster: { type: String, default: null },
    },
    media: {
      width: { type: Number, default: null },
      height: { type: Number, default: null },
      durationSec: { type: Number, default: null },
      codec: { type: String, default: null },
    },
    reviewState: { type: String, enum: REVIEW_STATES, default: 'not_in_review', required: true },
    uploadedBy: { type: String, required: true },
    notifyReviewers: { type: Boolean, default: false },
  },
  { ...baseSchemaOptions, collection: 'assetVersions' },
);

AssetVersionSchema.plugin(tenantPlugin, { index: false });
AssetVersionSchema.index({ workspaceId: 1, assetId: 1, number: 1 }, { unique: true });
AssetVersionSchema.index({ processingState: 1, updatedAt: 1 });

export type AssetVersionDoc = InferSchemaType<typeof AssetVersionSchema> & { _id: string };

export const AssetVersion = model('AssetVersion', AssetVersionSchema);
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
    /** Generated previews, stored next to the original and deleted with it (BR-22.3). */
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
      frameRate: { type: Number, default: null },
      pages: { type: Number, default: null },
    },
    /** Bytes of the generated previews. */
    derivedBytes: { type: Number, default: 0, min: 0 },
    /**
     * Bytes this version currently adds to the workspace's used storage (original + previews).
     * Blocking or purging subtracts exactly this, so storage is never counted twice.
     */
    countedBytes: { type: Number, default: 0, min: 0 },
    /** Malware scan result (P-22 step 3). */
    threatName: { type: String, default: null },
    blockedAt: { type: Date, default: null },
    /** Key in the quarantine bucket; cleared when the file is deleted after CFG-36. */
    quarantineKey: { type: String, default: null },
    reviewState: { type: String, enum: REVIEW_STATES, default: 'not_in_review', required: true },
    uploadedBy: { type: String, required: true },
    notifyReviewers: { type: Boolean, default: false },
    /** Pins placed on this version so far; the next pin gets the next number (P-34). */
    pinCount: { type: Number, default: 0, min: 0 },
  },
  { ...baseSchemaOptions, collection: 'assetVersions' },
);

AssetVersionSchema.plugin(tenantPlugin, { index: false });
AssetVersionSchema.index({ workspaceId: 1, assetId: 1, number: 1 }, { unique: true });
AssetVersionSchema.index({ processingState: 1, updatedAt: 1 });
AssetVersionSchema.index(
  { processingState: 1, blockedAt: 1 },
  { partialFilterExpression: { processingState: 'blocked' } },
);

export type AssetVersionDoc = InferSchemaType<typeof AssetVersionSchema> & { _id: string };

export const AssetVersion = model('AssetVersion', AssetVersionSchema);
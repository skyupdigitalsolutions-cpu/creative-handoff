// File: src/modules/uploads/upload-session.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';
import { UPLOAD_SESSION_STATES } from '../../shared/enums/index.js';

/**
 * Upload session (BPD §4.5, P-21). One per file. Holds the storage multipart upload ID and
 * the storage reservation, so parallel uploads can never push the workspace over its plan
 * (BR-21.1). Sessions not completed within CFG-30 are expired by the clean-up job.
 */
const UploadSessionSchema = new Schema(
  {
    _id: idField('ups'),
    workspaceId: { type: String, required: true, immutable: true },
    projectId: { type: String, required: true },
    folderId: { type: String, default: null },
    /** Pre-assigned asset ID for a new asset (or the existing asset for a new version, P-41). */
    assetId: { type: String, required: true },
    isNewVersion: { type: Boolean, default: false },
    /** 1 for a new asset. For a new version, the number expected at start; the real number is
     * given when the upload completes (P-41 step 5). */
    versionNumber: { type: Number, required: true, min: 1 },
    /** VR-03: email reviewers when this version is ready (sent by P-50). */
    notifyReviewers: { type: Boolean, default: false },
    fileName: { type: String, required: true },
    extension: { type: String, required: true },
    contentType: { type: String, required: true },
    sizeBytes: { type: Number, required: true, min: 1 },
    /** Browser's lastModified, so a resumed upload can be matched to the same file (UP-09). */
    fileLastModified: { type: Number, default: null },
    storageKey: { type: String, required: true },
    storageUploadId: { type: String, required: true },
    partSize: { type: Number, required: true },
    partCount: { type: Number, required: true },
    reservedBytes: { type: Number, required: true },
    state: { type: String, enum: UPLOAD_SESSION_STATES, default: 'started', required: true },
    expiresAt: { type: Date, required: true },
    createdBy: { type: String, required: true },
    completedAt: { type: Date, default: null },
    resultVersionId: { type: String, default: null },
    endReason: { type: String, default: null },
  },
  { ...baseSchemaOptions, collection: 'uploadSessions' },
);

UploadSessionSchema.plugin(tenantPlugin, { index: false });
UploadSessionSchema.index({ workspaceId: 1, createdBy: 1, state: 1 });
UploadSessionSchema.index({ state: 1, expiresAt: 1 });
// Finished sessions are kept 30 days for troubleshooting.
UploadSessionSchema.index(
  { completedAt: 1 },
  { expireAfterSeconds: 30 * 24 * 3600, partialFilterExpression: { state: 'completed' } },
);

export type UploadSessionDoc = InferSchemaType<typeof UploadSessionSchema> & { _id: string };

export const UploadSession = model('UploadSession', UploadSessionSchema);
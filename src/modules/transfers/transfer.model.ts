// File: src/modules/transfers/transfer.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { baseSchemaOptions, idField } from '../../database/schema.js';
import { TRANSFER_FILE_STATES, TRANSFER_STATES } from '../../shared/enums/index.js';

/**
 * Public Quick Transfer (BPD §16). Belongs to no workspace and uses no plan storage, so it has
 * no tenant plugin; every query goes through a hashed token or the clean-up job.
 *
 * Tokens are stored only as HMAC hashes (BR-48.1). Files live under public/{transferId}/
 * (BR-48.2), each uploaded with its own multipart upload like P-21.
 */
const TransferFileSchema = new Schema(
  {
    _id: idField('tfl'),
    name: { type: String, required: true },
    extension: { type: String, required: true },
    contentType: { type: String, required: true },
    sizeBytes: { type: Number, required: true, min: 1 },
    lastModified: { type: Number, default: null },
    storageKey: { type: String, required: true },
    storageUploadId: { type: String, default: null },
    partSize: { type: Number, required: true },
    partCount: { type: Number, required: true },
    state: { type: String, enum: TRANSFER_FILE_STATES, default: 'uploading', required: true },
    /** Why a file was removed: the threat name, or the reason the check couldn't finish. */
    scanDetail: { type: String, default: null },
    quarantineKey: { type: String, default: null },
    removedAt: { type: Date, default: null },
  },
  { _id: false },
);

const TransferSchema = new Schema(
  {
    _id: idField('trf'),
    /** Download link token (set when the sender finishes, P-48 step 5). */
    tokenHash: { type: String, default: null },
    manageTokenHash: { type: String, required: true },
    senderEmail: { type: String, default: null },
    message: { type: String, default: null },
    files: { type: [TransferFileSchema], default: [] },
    totalBytes: { type: Number, required: true },
    state: { type: String, enum: TRANSFER_STATES, default: 'uploading', required: true },
    /** Until when the sender may finish uploading (CFG-30). */
    uploadExpiresAt: { type: Date, required: true },
    /** Link expiry (CFG-59), set when the sender finishes. */
    expiresAt: { type: Date, default: null },
    downloadCount: { type: Number, default: 0 },
    creatorIp: { type: String, required: true },
    finishedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    /** Set once every file of an ended transfer is gone from storage (BR-49.2). */
    purgedAt: { type: Date, default: null },
    abuseReports: { type: Number, default: 0 },
  },
  { ...baseSchemaOptions, collection: 'transfers' },
);

TransferSchema.index(
  { tokenHash: 1 },
  { unique: true, partialFilterExpression: { tokenHash: { $type: 'string' } } },
);
TransferSchema.index({ manageTokenHash: 1 }, { unique: true });
// Per-IP daily limit (CFG-59, TR-04).
TransferSchema.index({ creatorIp: 1, createdAt: -1 });
// Clean-up job (CFG-77).
TransferSchema.index({ state: 1, expiresAt: 1 });
TransferSchema.index({ state: 1, uploadExpiresAt: 1 });
TransferSchema.index({ purgedAt: 1, state: 1 });
// Ended transfers are kept 90 days after purge for support questions, then removed.
TransferSchema.index({ purgedAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });

export type TransferFileDoc = InferSchemaType<typeof TransferFileSchema> & { _id: string };
export type TransferDoc = Omit<InferSchemaType<typeof TransferSchema>, 'files'> & {
  _id: string;
  files: TransferFileDoc[];
};

export const Transfer = model('Transfer', TransferSchema);
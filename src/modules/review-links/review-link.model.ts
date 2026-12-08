// File: src/modules/review-links/review-link.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { revisionPlugin } from '../../database/plugins/revision.plugin.js';
import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';
import { REVIEW_LINK_STATES, REVIEW_LINK_TARGETS } from '../../shared/enums/index.js';

/**
 * Review link (BPD §5, P-31). The token is stored as a hash (to find the link) and encrypted
 * (so the team can copy it again). The password uses Argon2id (BR-31.3); `passwordVersion`
 * goes up whenever it changes, which ends every reviewer session of the link (P-32 step 4).
 *
 * `state` holds Active / Paused / Revoked and Expired once the clean-up job has seen the
 * expiry; every read also treats an Active link past `expiresAt` as Expired (§4.8).
 */
const ReviewLinkSchema = new Schema(
  {
    _id: idField('rvl'),
    workspaceId: { type: String, required: true, immutable: true },
    projectId: { type: String, required: true, immutable: true },
    name: { type: String, default: '' },
    targetType: { type: String, enum: REVIEW_LINK_TARGETS, required: true, immutable: true },
    /** Selected assets (targetType "assets"); empty for Whole project links (BR-31.2). */
    assetIds: { type: [{ type: String }], default: [] },
    tokenHash: { type: String, required: true },
    tokenEncrypted: { type: String, required: true },
    state: { type: String, enum: REVIEW_LINK_STATES, default: 'active', required: true },
    expiresAt: { type: Date, required: true },
    passwordHash: { type: String, default: null },
    passwordVersion: { type: Number, default: 0 },
    allowDownload: { type: Boolean, default: false },
    /** null = unlimited. */
    downloadLimit: { type: Number, default: null },
    downloadCount: { type: Number, default: 0 },
    viewCount: { type: Number, default: 0 },
    lastOpenedAt: { type: Date, default: null },
    showDetails: { type: Boolean, default: true },
    useBranding: { type: Boolean, default: true },
    createdBy: { type: String, required: true, immutable: true },
    pausedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: String, default: null },
  },
  { ...baseSchemaOptions, collection: 'reviewLinks' },
);

ReviewLinkSchema.plugin(tenantPlugin, { index: false });
ReviewLinkSchema.plugin(revisionPlugin);
ReviewLinkSchema.index({ tokenHash: 1 }, { unique: true });
ReviewLinkSchema.index({ workspaceId: 1, projectId: 1, createdAt: -1 });
// Plan limit (RL-04) and coverage (§4.7).
ReviewLinkSchema.index({ workspaceId: 1, state: 1, expiresAt: 1 });
// Clean-up job: Active links past expiry.
ReviewLinkSchema.index({ state: 1, expiresAt: 1 });

export type ReviewLinkDoc = InferSchemaType<typeof ReviewLinkSchema> & { _id: string; rev?: number };

export const ReviewLink = model('ReviewLink', ReviewLinkSchema);
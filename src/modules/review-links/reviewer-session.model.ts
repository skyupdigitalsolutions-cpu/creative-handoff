// File: src/modules/review-links/reviewer-session.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';

/**
 * Reviewer session (BPD §5, P-33 step 3): who a guest said they are on one link, in one
 * browser. The browser holds a random cookie; only its hash is stored. Ends on "Switch
 * reviewer" or when the link password changes (P-32 step 4). Past comments and decisions
 * keep the name and email they were made with.
 */
const ReviewerSessionSchema = new Schema(
  {
    _id: idField('rvs'),
    workspaceId: { type: String, required: true, immutable: true },
    reviewLinkId: { type: String, required: true, immutable: true },
    name: { type: String, required: true },
    email: { type: String, required: true },
    cookieTokenHash: { type: String, required: true },
    /** The link's passwordVersion when the session started. */
    passwordVersion: { type: Number, default: 0 },
    /** Email verified until (P-35, Week 3). */
    verifiedUntil: { type: Date, default: null },
    firstSeenAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    ip: { type: String, default: null },
    userAgent: { type: String, default: null },
    endedAt: { type: Date, default: null },
    endReason: { type: String, default: null },
  },
  { ...baseSchemaOptions, collection: 'reviewerSessions' },
);

ReviewerSessionSchema.plugin(tenantPlugin, { index: false });
ReviewerSessionSchema.index({ cookieTokenHash: 1 }, { unique: true });
ReviewerSessionSchema.index({ workspaceId: 1, reviewLinkId: 1, endedAt: 1 });

export type ReviewerSessionDoc = InferSchemaType<typeof ReviewerSessionSchema> & { _id: string };

export const ReviewerSession = model('ReviewerSession', ReviewerSessionSchema);
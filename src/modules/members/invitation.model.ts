// File: src/modules/members/invitation.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';

/**
 * Invitation (P-09 to P-11). The accept link carries "<invitationId>.<secret>"; only the
 * secret's hash is stored, and Resend/Copy replace it, so only one link works at a time
 * (BR-11.1). A Pending invitation reserves a member seat until accepted, revoked or expired
 * (BR-09.1). "Expired" is a Pending invitation past expiresAt; it is shown as Expired and
 * can be resent.
 */
export const INVITATION_STATES = ['pending', 'accepted', 'revoked'] as const;

const InvitationSchema = new Schema(
  {
    _id: idField('inv'),
    workspaceId: { type: String, required: true, immutable: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    role: { type: String, enum: ['member', 'admin'], required: true },
    message: { type: String, default: null },
    tokenHash: { type: String, required: true },
    state: { type: String, enum: INVITATION_STATES, default: 'pending', required: true },
    expiresAt: { type: Date, required: true },
    invitedBy: { type: String, required: true },
    /** Every send (first send, Resend, Copy link) for the CFG-14 limit and "Last sent". */
    sendLog: { type: [{ type: Date }], default: [] },
    acceptedBy: { type: String, default: null },
    acceptedAt: { type: Date, default: null },
    revokedBy: { type: String, default: null },
    revokedAt: { type: Date, default: null },
  },
  { ...baseSchemaOptions, collection: 'invitations' },
);

InvitationSchema.plugin(tenantPlugin, { index: false });
InvitationSchema.index({ workspaceId: 1, state: 1, expiresAt: 1 });
InvitationSchema.index({ workspaceId: 1, email: 1, state: 1 });
// For "pending invitations for my email" after sign-in (AU-15).
InvitationSchema.index({ email: 1, state: 1 });

export type InvitationDoc = InferSchemaType<typeof InvitationSchema> & { _id: string };

export const Invitation = model('Invitation', InvitationSchema);

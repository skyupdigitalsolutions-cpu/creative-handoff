// File: src/modules/members/membership.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';
import { MEMBERSHIP_STATES, ROLES } from '../../shared/enums/index.js';

/**
 * Membership: links a user to a workspace with a role (PRD §8).
 * Access to /w/{slug}/… is decided only from an Active membership (G-16).
 * Ended memberships are kept for history; re-inviting creates a new membership.
 */
const MembershipSchema = new Schema(
  {
    _id: idField('mem'),
    // Declared here for typing; the tenant plugin enforces it on every query.
    workspaceId: { type: String, required: true, immutable: true },
    userId: { type: String, required: true },
    role: { type: String, enum: ROLES, required: true },
    state: { type: String, enum: MEMBERSHIP_STATES, default: 'active', required: true },
    joinedAt: { type: Date, default: () => new Date() },
    endedAt: { type: Date, default: null },
    endedReason: {
      type: String,
      enum: ['removed', 'left', 'workspace_deleted', 'account_deleted', null],
      default: null,
    },
  },
  { ...baseSchemaOptions, collection: 'memberships' },
);

// workspaceId is indexed through the compound indexes below.
MembershipSchema.plugin(tenantPlugin, { index: false });

// One active membership per user per workspace (PRD §12: userId + workspaceId; workspaceId + role).
MembershipSchema.index(
  { workspaceId: 1, userId: 1 },
  { unique: true, partialFilterExpression: { state: 'active' }, name: 'active_member_unique' },
);
MembershipSchema.index({ workspaceId: 1, role: 1 });
MembershipSchema.index({ userId: 1, state: 1 });

export type MembershipDoc = InferSchemaType<typeof MembershipSchema>;

export const Membership = model('Membership', MembershipSchema);

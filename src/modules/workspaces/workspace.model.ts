// File: src/modules/workspaces/workspace.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { revisionPlugin } from '../../database/plugins/revision.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';
import { LIMIT_KINDS, PLAN_CODES, WORKSPACE_STATES } from '../../shared/enums/index.js';

/**
 * Workspace: the tenant (PRD §8). Its `_id` is the `workspaceId` on every other record.
 * Not tenant-scoped itself. Created in P-07 (Week 1 Day 5); Day 2 needs it for access checks.
 */
const WorkspaceSchema = new Schema(
  {
    _id: idField('ws'),
    name: { type: String, required: true, trim: true, maxlength: 60 },
    /** URL segment: /w/{slug}/…  Random suffix, never sequential (P-07). */
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    logoKey: { type: String, default: null },
    brandColour: { type: String, default: null },
    ownerUserId: { type: String, required: true, index: true },
    planCode: { type: String, enum: PLAN_CODES, default: 'free', required: true },
    state: { type: String, enum: WORKSPACE_STATES, default: 'active', required: true },
    /** Limits currently exceeded (G-17). Empty = within plan. */
    overLimit: { type: [{ type: String, enum: LIMIT_KINDS }], default: [] },
    storageUsedBytes: { type: Number, default: 0, min: 0 },
    storageReservedBytes: { type: Number, default: 0, min: 0 },
    /** Workspace-scope CFG values (CFG-39…CFG-55), keyed by CFG ID. */
    settings: { type: Schema.Types.Mixed, default: {} },
    deletionDueAt: { type: Date, default: null },
    suspendedReason: { type: String, default: null },
    createdBy: { type: String, required: true },
  },
  { ...baseSchemaOptions, collection: 'workspaces', minimize: false },
);

WorkspaceSchema.plugin(revisionPlugin);

export type WorkspaceDoc = InferSchemaType<typeof WorkspaceSchema>;

export const Workspace = model('Workspace', WorkspaceSchema);

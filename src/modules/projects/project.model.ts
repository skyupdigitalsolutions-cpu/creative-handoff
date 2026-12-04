// File: src/modules/projects/project.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { revisionPlugin } from '../../database/plugins/revision.plugin.js';
import { softDeletePlugin } from '../../database/plugins/soft-delete.plugin.js';
import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';
import { PROJECT_STATES, WORK_STATUSES } from '../../shared/enums/index.js';

/**
 * Project (P-16 to P-20). States: Active → Archived (read-only) and either → In Trash
 * (restorable for CFG-18, then purged). `workStatus` is only a label (BR-16.2).
 *
 * `nameKey` is the lower-cased name; a unique index on it covers Active and Archived
 * projects, so two people creating "Diwali" and "diwali" at once can't both succeed (P-16).
 */
const ProjectSchema = new Schema(
  {
    _id: idField('prj'),
    workspaceId: { type: String, required: true, immutable: true },
    name: { type: String, required: true, trim: true },
    nameKey: { type: String, required: true },
    clientName: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    workStatus: { type: String, enum: WORK_STATUSES, default: 'in_progress', required: true },
    state: { type: String, enum: PROJECT_STATES, default: 'active', required: true },
    createdBy: { type: String, required: true },
    archivedAt: { type: Date, default: null },
    // Trash fields, declared here for typing; the soft-delete plugin manages them.
    trashedAt: { type: Date, default: null },
    trashedBy: { type: String, default: null },
    previousState: { type: String, default: null },
    /** When the purge job deletes it (trashedAt + CFG-18). */
    purgeAt: { type: Date, default: null },
    rev: { type: Number, default: 0, min: 0 },
  },
  { ...baseSchemaOptions, collection: 'projects' },
);

ProjectSchema.plugin(tenantPlugin, { index: false });
ProjectSchema.plugin(revisionPlugin);
ProjectSchema.plugin(softDeletePlugin);

// PRD §12: projects: workspaceId + status.
ProjectSchema.index({ workspaceId: 1, state: 1, updatedAt: -1 });
ProjectSchema.index(
  { workspaceId: 1, nameKey: 1 },
  {
    unique: true,
    partialFilterExpression: { state: { $in: ['active', 'archived'] } },
    name: 'live_name_unique',
  },
);
ProjectSchema.index({ state: 1, purgeAt: 1 });

export type ProjectDoc = InferSchemaType<typeof ProjectSchema> & { _id: string };

export const Project = model('Project', ProjectSchema);

export const nameKeyOf = (name: string): string => name.normalize('NFKC').trim().toLowerCase();

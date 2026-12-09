// File: src/modules/audit/audit.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { baseSchemaOptions, idField } from '../../database/schema.js';
import { ACTOR_TYPES } from '../../shared/enums/index.js';

import { AUDIT_ACTIONS } from './audit.actions.js';

/**
 * Audit record (P-62, PRD §23). Append-only: never updated or deleted by the app; removed only
 * by the retention job after CFG-74 (2 years).
 *
 * Not tenant-plugin scoped because platform events (admin actions, sign-in) have no workspace,
 * but every workspace event carries `workspaceId` and reads always filter by it (Week 4).
 */
const AuditLogSchema = new Schema(
  {
    _id: idField('aud'),
    workspaceId: { type: String, default: null },
    actorType: { type: String, enum: ACTOR_TYPES, required: true },
    actorId: { type: String, default: null },
    action: { type: String, enum: AUDIT_ACTIONS, required: true },
    entityType: { type: String, required: true },
    entityId: { type: String, default: null },
    metadata: { type: Schema.Types.Mixed, default: {} },
    ipAddress: { type: String, default: null },
    userAgent: { type: String, default: null },
    requestId: { type: String, default: null },
  },
  {
    ...baseSchemaOptions,
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'auditLogs',
    minimize: false,
  },
);

AuditLogSchema.index({ workspaceId: 1, createdAt: -1 });
AuditLogSchema.index({ action: 1, createdAt: -1 });
AuditLogSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });
// Asset history (P-42): events about one asset's versions, and review-link events of a project.
AuditLogSchema.index(
  { workspaceId: 1, 'metadata.assetId': 1, createdAt: -1 },
  { partialFilterExpression: { 'metadata.assetId': { $type: 'string' } } },
);
AuditLogSchema.index(
  { workspaceId: 1, 'metadata.projectId': 1, createdAt: -1 },
  { partialFilterExpression: { 'metadata.projectId': { $type: 'string' } } },
);

export type AuditLogDoc = InferSchemaType<typeof AuditLogSchema>;

export const AuditLog = model('AuditLog', AuditLogSchema);
// File: src/modules/outbox/outbox.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { baseSchemaOptions, idField } from '../../database/schema.js';

import { OUTBOX_EVENT_TYPES } from './outbox.events.js';

/**
 * Transactional outbox (G-24). Business code writes an event here in the same transaction as
 * the change; the outbox relay (worker process) later hands it to a BullMQ queue. So:
 * - a saved change always gets its email/notification/job eventually, and
 * - a failed email can never roll back or block the change.
 *
 * Not tenant-scoped: the relay reads events from every workspace.
 */
const OutboxEventSchema = new Schema(
  {
    _id: idField('obx'),
    type: { type: String, enum: OUTBOX_EVENT_TYPES, required: true },
    payload: { type: Schema.Types.Mixed, required: true },
    workspaceId: { type: String, default: null },
    state: { type: String, enum: ['pending', 'processing', 'dispatched', 'failed'], default: 'pending' },
    attempts: { type: Number, default: 0 },
    availableAt: { type: Date, default: () => new Date() },
    lockedAt: { type: Date, default: null },
    dispatchedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  { ...baseSchemaOptions, collection: 'outboxEvents', minimize: false },
);

OutboxEventSchema.index({ state: 1, availableAt: 1 });
// Dispatched events are kept 7 days for troubleshooting, then removed by MongoDB.
OutboxEventSchema.index(
  { dispatchedAt: 1 },
  { expireAfterSeconds: 7 * 24 * 3600, partialFilterExpression: { state: 'dispatched' } },
);

export type OutboxEventDoc = InferSchemaType<typeof OutboxEventSchema>;

export const OutboxEvent = model('OutboxEvent', OutboxEventSchema);

// File: src/modules/audit/audit.service.ts

import type { Request } from 'express';
import type { ClientSession } from 'mongoose';

import { clientIp } from '../../middleware/rate-limit.js';
import type { ActorType } from '../../shared/enums/index.js';

import type { AuditAction } from './audit.actions.js';
import { AuditLog } from './audit.model.js';

/** Who did it and from where. Build it with `actorFromRequest(req)` in controllers. */
export interface AuditActor {
  actorType: ActorType;
  actorId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string | null;
}

export interface AuditEntry {
  action: AuditAction;
  workspaceId: string | null;
  entityType: string;
  entityId: string | null;
  /** Old/new values, counts, reasons. Never secrets, tokens, OTPs or file contents. */
  metadata?: Record<string, unknown>;
}

export function actorFromRequest(req: Request): AuditActor {
  return {
    actorType: req.auth ? 'user' : 'guest',
    actorId: req.auth?.userId ?? null,
    ipAddress: clientIp(req),
    userAgent: req.get('user-agent')?.slice(0, 500) ?? null,
    requestId: req.requestId ?? null,
  };
}

export const systemActor = (requestId: string | null = null): AuditActor => ({
  actorType: 'system',
  actorId: null,
  ipAddress: null,
  userAgent: null,
  requestId,
});

/**
 * Writes one audit record. Pass the transaction `session` for critical actions so the record
 * commits together with the change (BR-62.2, G-24):
 *
 *   await withTransaction(async (session) => {
 *     const project = await createProject(…, session);
 *     await recordAudit(actor, { action: 'PROJECT_CREATED', … }, session);
 *     await enqueueOutbox('email.send', …, { session });
 *   });
 */
export async function recordAudit(
  actor: AuditActor,
  entry: AuditEntry,
  session?: ClientSession,
): Promise<void> {
  await AuditLog.create(
    [
      {
        ...actor,
        action: entry.action,
        workspaceId: entry.workspaceId,
        entityType: entry.entityType,
        entityId: entry.entityId,
        metadata: entry.metadata ?? {},
      },
    ],
    session ? { session } : {},
  );
}

// ---------------------------------------------------------------------------------------------
// Reading (BR-42.1: history comes from these immutable records)
// ---------------------------------------------------------------------------------------------

export interface AuditRecord {
  id: string;
  action: AuditAction;
  actorType: ActorType;
  actorId: string | null;
  entityType: string;
  entityId: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
}

/**
 * One page of a workspace's audit records, newest first. `match` adds the caller's conditions
 * (any of them, as $or clauses); `before` is the last record of the previous page.
 */
export async function findAuditPage(input: {
  workspaceId: string;
  anyOf: Record<string, unknown>[];
  and?: Record<string, unknown>[];
  since?: Date;
  before?: { createdAt: Date; id: string } | null;
  limit: number;
}): Promise<AuditRecord[]> {
  if (input.anyOf.length === 0) return [];
  const and: Record<string, unknown>[] = [{ $or: input.anyOf }, ...(input.and ?? [])];
  if (input.before) {
    and.push({
      $or: [
        { createdAt: { $lt: input.before.createdAt } },
        { createdAt: input.before.createdAt, _id: { $lt: input.before.id } },
      ],
    });
  }
  const rows = await AuditLog.find({
    workspaceId: input.workspaceId,
    ...(input.since ? { createdAt: { $gte: input.since } } : {}),
    $and: and,
  })
    .sort({ createdAt: -1, _id: -1 })
    .limit(input.limit)
    .lean();
  return rows.map((r) => ({
    id: r._id,
    action: r.action,
    actorType: r.actorType,
    actorId: r.actorId ?? null,
    entityType: r.entityType,
    entityId: r.entityId ?? null,
    metadata: (r.metadata ?? {}) as Record<string, unknown>,
    createdAt: r.createdAt,
  }));
}
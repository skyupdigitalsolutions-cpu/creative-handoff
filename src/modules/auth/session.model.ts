// File: src/modules/auth/session.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { baseSchemaOptions, idField } from '../../database/schema.js';
import { SESSION_END_REASONS } from '../../shared/enums/index.js';

/**
 * Session (P-03). One per signed-in browser. The refresh token itself is never stored,
 * only its hash (BR-03.1). Each refresh rotates the token; the previous hash is kept briefly
 * so a reused old token can be detected (AC-03.1) without punishing two tabs that refresh
 * at the same moment (AC-03.2).
 */
const SessionSchema = new Schema(
  {
    _id: idField('ses'),
    userId: { type: String, required: true },
    refreshTokenHash: { type: String, required: true },
    previousRefreshTokenHash: { type: String, default: null },
    rotatedAt: { type: Date, default: null },
    userAgent: { type: String, default: null },
    ip: { type: String, default: null },
    lastUsedAt: { type: Date, default: () => new Date() },
    idleExpiresAt: { type: Date, required: true },
    absoluteExpiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, enum: [...SESSION_END_REASONS, null], default: null },
  },
  { ...baseSchemaOptions, collection: 'sessions' },
);

SessionSchema.index({ userId: 1, revokedAt: 1, absoluteExpiresAt: 1 });
// Ended sessions are removed 30 days after their absolute expiry.
SessionSchema.index({ absoluteExpiresAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

export type SessionDoc = InferSchemaType<typeof SessionSchema> & { _id: string };

export const Session = model('Session', SessionSchema);

export function isSessionActive(
  session: Pick<SessionDoc, 'revokedAt' | 'idleExpiresAt' | 'absoluteExpiresAt'>,
  now = new Date(),
): boolean {
  return !session.revokedAt && session.idleExpiresAt > now && session.absoluteExpiresAt > now;
}

// File: src/modules/auth/session.service.ts

import type { ClientSession } from 'mongoose';

import { cfg } from '../../config/cfg.service.js';
import { AppError } from '../../errors/app-error.js';
import { unauthorized } from '../../errors/http-errors.js';
import { hashesEqual, hashSecret } from '../../lib/crypto.js';
import { signAccessToken } from '../../lib/jwt.js';
import { logger } from '../../lib/logger.js';
import type { SessionEndReason } from '../../shared/enums/index.js';
import { newToken } from '../../utils/id.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { findUserState } from '../users/user.service.js';

import { isSessionActive, Session } from './session.model.js';

/**
 * Sessions (P-03).
 *
 * The refresh cookie holds "<sessionId>.<random token>". The session is found by ID and the
 * token checked against the stored hash in constant time. Every refresh rotates the token.
 * Presenting the token that was just rotated away is accepted for REUSE_GRACE_MS (two tabs
 * refreshing at once, AC-03.2); any older token means it was copied: the whole session is
 * revoked (AC-03.1) and SESSION_REUSE_DETECTED is audited.
 */

const REUSE_GRACE_MS = 30_000;

export interface ClientInfo {
  ip: string | null;
  userAgent: string | null;
}

export interface IssuedTokens {
  sessionId: string;
  accessToken: string;
  accessTokenExpiresIn: number;
  /** Only set when a new refresh token was issued (new session or rotation). */
  refreshCookie: { value: string; maxAgeMs: number } | null;
}

const hashToken = (token: string) => hashSecret('refresh-token', token);

function accessTokenFor(userId: string, sessionId: string) {
  return {
    accessToken: signAccessToken({ sub: userId, sid: sessionId }),
    accessTokenExpiresIn: cfg.get('CFG-08'),
  };
}

/** Creates a session after sign-in. Ends the oldest session beyond CFG-11. */
export async function createSession(
  userId: string,
  client: ClientInfo,
  session?: ClientSession,
): Promise<IssuedTokens> {
  const now = new Date();
  const maxSessions = cfg.get('CFG-11');

  const active = await Session.find({ userId, revokedAt: null, absoluteExpiresAt: { $gt: now } })
    .sort({ lastUsedAt: 1 })
    .select({ _id: 1, idleExpiresAt: 1 })
    .session(session ?? null)
    .lean();
  const stillActive = active.filter((s) => s.idleExpiresAt > now);
  const excess = stillActive.length - maxSessions + 1;
  if (excess > 0) {
    const oldest = stillActive.slice(0, excess).map((s) => s._id);
    await Session.updateMany(
      { _id: { $in: oldest } },
      { $set: { revokedAt: now, revokedReason: 'session_limit' } },
      session ? { session } : {},
    );
  }

  const token = newToken(32);
  const absoluteExpiresAt = new Date(now.getTime() + cfg.get('CFG-10') * 1000);
  const idleExpiresAt = new Date(
    Math.min(now.getTime() + cfg.get('CFG-09') * 1000, absoluteExpiresAt.getTime()),
  );
  const [created] = await Session.create(
    [
      {
        userId,
        refreshTokenHash: hashToken(token),
        userAgent: client.userAgent?.slice(0, 500) ?? null,
        ip: client.ip,
        lastUsedAt: now,
        idleExpiresAt,
        absoluteExpiresAt,
      },
    ],
    session ? { session } : {},
  );
  if (!created) throw new Error('Session was not created');

  return {
    sessionId: created._id,
    ...accessTokenFor(userId, created._id),
    refreshCookie: {
      value: `${created._id}.${token}`,
      maxAgeMs: absoluteExpiresAt.getTime() - now.getTime(),
    },
  };
}

function parseCookie(value: string | undefined): { sessionId: string; token: string } | null {
  if (!value) return null;
  const dot = value.indexOf('.');
  if (dot <= 0) return null;
  return { sessionId: value.slice(0, dot), token: value.slice(dot + 1) };
}

function endedError(reason: string | null | undefined): AppError {
  return reason === 'signed_out_elsewhere'
    ? new AppError({ status: 401, code: 'SESSION_ENDED_ELSEWHERE', messageId: 'AU-14' })
    : unauthorized('SESSION_EXPIRED');
}

/** Refresh (P-03 steps 3–5). Returns a new access token and, normally, a rotated refresh token. */
export async function refreshSession(
  cookieValue: string | undefined,
  actor: AuditActor,
): Promise<IssuedTokens> {
  const parsed = parseCookie(cookieValue);
  if (!parsed) throw unauthorized('REFRESH_TOKEN_MISSING');

  const now = new Date();
  const current = await Session.findById(parsed.sessionId).lean();
  if (!current) throw unauthorized('SESSION_EXPIRED');
  if (!isSessionActive(current, now)) throw endedError(current.revokedReason);

  const userState = await findUserState(current.userId);
  if (userState !== 'active') {
    await revokeSession(current._id, userState === 'disabled' ? 'user_disabled' : 'account_deleted');
    if (userState === 'disabled')
      throw new AppError({ status: 403, code: 'USER_DISABLED', messageId: 'AU-08' });
    throw unauthorized('SESSION_EXPIRED');
  }

  const presentedHash = hashToken(parsed.token);

  if (hashesEqual(presentedHash, current.refreshTokenHash)) {
    const token = newToken(32);
    const idleExpiresAt = new Date(
      Math.min(now.getTime() + cfg.get('CFG-09') * 1000, current.absoluteExpiresAt.getTime()),
    );
    // Conditional on the hash still being current, so two parallel refreshes can't both rotate.
    const rotated = await Session.findOneAndUpdate(
      { _id: current._id, refreshTokenHash: current.refreshTokenHash, revokedAt: null },
      {
        $set: {
          refreshTokenHash: hashToken(token),
          previousRefreshTokenHash: current.refreshTokenHash,
          rotatedAt: now,
          lastUsedAt: now,
          idleExpiresAt,
        },
      },
    ).lean();
    if (rotated) {
      return {
        sessionId: current._id,
        ...accessTokenFor(current.userId, current._id),
        refreshCookie: {
          value: `${current._id}.${token}`,
          maxAgeMs: current.absoluteExpiresAt.getTime() - now.getTime(),
        },
      };
    }
    // Another tab rotated a moment ago: fall through to the grace check below.
  }

  const latest = (await Session.findById(current._id).lean()) ?? current;
  const previousHash = latest.previousRefreshTokenHash;
  const rotatedAt = latest.rotatedAt;
  const withinGrace =
    typeof previousHash === 'string' &&
    rotatedAt instanceof Date &&
    hashesEqual(presentedHash, previousHash) &&
    now.getTime() - rotatedAt.getTime() < REUSE_GRACE_MS;
  if (withinGrace && isSessionActive(latest, now)) {
    // Browser already has (or is receiving) the new cookie; just hand out an access token.
    await Session.updateOne({ _id: latest._id }, { $set: { lastUsedAt: now } });
    return { sessionId: latest._id, ...accessTokenFor(latest.userId, latest._id), refreshCookie: null };
  }

  // An old token was presented: treat as theft (P-03 failure table).
  await revokeSession(latest._id, 'reuse_detected');
  await recordAudit(
    { ...actor, actorType: 'user', actorId: latest.userId },
    { action: 'SESSION_REUSE_DETECTED', workspaceId: null, entityType: 'session', entityId: latest._id },
  ).catch((error: unknown) => logger.error({ err: error }, 'Could not audit session reuse'));
  throw unauthorized('SESSION_REUSE_DETECTED');
}

export async function revokeSession(
  sessionId: string,
  reason: SessionEndReason,
  session?: ClientSession,
): Promise<void> {
  await Session.updateOne(
    { _id: sessionId, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: reason } },
    session ? { session } : {},
  );
}

/** Signs a cookie's session out. Unknown or already-ended sessions are ignored. */
export async function signOutByCookie(cookieValue: string | undefined): Promise<void> {
  const parsed = parseCookie(cookieValue);
  if (!parsed) return;
  const current = await Session.findById(parsed.sessionId).lean();
  if (current && hashesEqual(hashToken(parsed.token), current.refreshTokenHash)) {
    await revokeSession(current._id, 'sign_out');
  }
}

/** Signs out one of the user's own sessions from the Sessions list. False if not found. */
export async function revokeUserSession(userId: string, sessionId: string): Promise<boolean> {
  const result = await Session.updateOne(
    { _id: sessionId, userId, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: 'signed_out_elsewhere' } },
  );
  return result.modifiedCount > 0;
}

export async function revokeAllUserSessions(
  userId: string,
  reason: SessionEndReason,
  options: { exceptSessionId?: string; session?: ClientSession } = {},
): Promise<number> {
  const result = await Session.updateMany(
    {
      userId,
      revokedAt: null,
      ...(options.exceptSessionId ? { _id: { $ne: options.exceptSessionId } } : {}),
    },
    { $set: { revokedAt: new Date(), revokedReason: reason } },
    options.session ? { session: options.session } : {},
  );
  return result.modifiedCount;
}

export interface SessionSummary {
  id: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: Date;
  lastUsedAt: Date;
  current: boolean;
}

/** Active sessions for the Sessions list (P-03 step 7), most recently used first. */
export async function listSessions(userId: string, currentSessionId: string): Promise<SessionSummary[]> {
  const now = new Date();
  const sessions = await Session.find({
    userId,
    revokedAt: null,
    idleExpiresAt: { $gt: now },
    absoluteExpiresAt: { $gt: now },
  })
    .sort({ lastUsedAt: -1 })
    .lean();
  return sessions.map((s) => ({
    id: s._id,
    userAgent: s.userAgent ?? null,
    ip: s.ip ?? null,
    createdAt: s.createdAt,
    lastUsedAt: s.lastUsedAt,
    current: s._id === currentSessionId,
  }));
}

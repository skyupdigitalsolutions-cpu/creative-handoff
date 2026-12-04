// File: src/middleware/authenticate.ts

import type { RequestHandler } from 'express';

import { AppError } from '../errors/app-error.js';
import { unauthorized } from '../errors/http-errors.js';
import { verifyAccessToken } from '../lib/jwt.js';
import { isSessionActive, Session } from '../modules/auth/session.model.js';
import { isProfileComplete, User } from '../modules/users/user.model.js';

/**
 * Requires a valid access token: `Authorization: Bearer <token>` (P-03).
 *
 * Besides the token's signature and expiry, every request re-checks the session and the user
 * (BR-03.2), so signing out elsewhere, disabling a user or deleting an account takes effect
 * immediately, not just when the access token runs out.
 *
 * Missing / invalid / expired → 401 GEN-08 (the app refreshes once silently, G-12).
 * Session ended from another device → 401 AU-14. Disabled user → 403 AU-08.
 * Sets `req.auth` and `req.user`.
 */
export const authenticate: RequestHandler = async (req, _res, next) => {
  const header = req.get('authorization');
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  if (!match?.[1]) throw unauthorized('TOKEN_MISSING');

  const result = verifyAccessToken(match[1]);
  if (!result.ok) throw unauthorized(result.reason === 'expired' ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID');
  const { sub: userId, sid: sessionId } = result.claims;

  const [session, user] = await Promise.all([
    Session.findById(sessionId)
      .select({ userId: 1, revokedAt: 1, revokedReason: 1, idleExpiresAt: 1, absoluteExpiresAt: 1 })
      .lean(),
    User.findById(userId)
      .select({ email: 1, name: 1, state: 1, termsAcceptedAt: 1, isPlatformAdmin: 1 })
      .lean(),
  ]);

  if (!session || session.userId !== userId) throw unauthorized('SESSION_EXPIRED');
  if (!isSessionActive(session)) {
    if (session.revokedReason === 'signed_out_elsewhere') {
      throw new AppError({ status: 401, code: 'SESSION_ENDED_ELSEWHERE', messageId: 'AU-14' });
    }
    throw unauthorized('SESSION_EXPIRED');
  }
  if (!user || user.state === 'deleted') throw unauthorized('SESSION_EXPIRED');
  if (user.state === 'disabled')
    throw new AppError({ status: 403, code: 'USER_DISABLED', messageId: 'AU-08' });

  req.auth = { userId, sessionId };
  req.user = {
    id: user._id,
    email: user.email,
    name: user.name ?? null,
    profileComplete: isProfileComplete(user),
    isPlatformAdmin: user.isPlatformAdmin,
  };
  next();
};

/**
 * Blocks the app until the name/terms step is done (P-01 step 8, "User closes during
 * name/terms step"). Mount after `authenticate` everywhere except the profile-completion,
 * profile and sign-out routes.
 */
export const requireCompleteProfile: RequestHandler = (req, _res, next) => {
  if (!req.user) throw unauthorized();
  if (!req.user.profileComplete) {
    throw new AppError({ status: 403, code: 'PROFILE_INCOMPLETE', messageId: 'AU-09' });
  }
  next();
};

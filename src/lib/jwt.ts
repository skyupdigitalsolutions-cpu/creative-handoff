// File: src/lib/jwt.ts

import jwt from 'jsonwebtoken';

import { cfg } from '../config/cfg.service.js';
import { env } from '../config/env.js';

/**
 * Access tokens (P-03): short-lived JWTs held in browser memory only, never in localStorage.
 * They carry only the user ID and session ID; everything else is looked up per request.
 * Refresh tokens are opaque random values stored hashed (Week 1 Days 3–4), not JWTs.
 */

const ISSUER = 'chh-api';
const AUDIENCE = 'chh-web';
const ALGORITHM = 'HS256';

export interface AccessTokenClaims {
  /** User ID */
  sub: string;
  /** Session ID */
  sid: string;
}

export function signAccessToken(claims: AccessTokenClaims): string {
  return jwt.sign({ sid: claims.sid }, env.JWT_SECRET, {
    algorithm: ALGORITHM,
    subject: claims.sub,
    issuer: ISSUER,
    audience: AUDIENCE,
    expiresIn: cfg.get('CFG-08'),
  });
}

export type VerifyResult =
  { ok: true; claims: AccessTokenClaims } | { ok: false; reason: 'expired' | 'invalid' };

export function verifyAccessToken(token: string): VerifyResult {
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, {
      algorithms: [ALGORITHM],
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    if (typeof payload === 'string' || typeof payload.sub !== 'string' || typeof payload.sid !== 'string') {
      return { ok: false, reason: 'invalid' };
    }
    return { ok: true, claims: { sub: payload.sub, sid: payload.sid } };
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) return { ok: false, reason: 'expired' };
    return { ok: false, reason: 'invalid' };
  }
}

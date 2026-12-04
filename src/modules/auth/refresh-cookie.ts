// File: src/modules/auth/refresh-cookie.ts

import type { CookieOptions, Request, Response } from 'express';

import { env, isProduction } from '../../config/env.js';

/**
 * Refresh-token cookie (P-03 step 1): HttpOnly, Secure (in production), SameSite=Lax, and
 * limited to the auth path so it is never sent with ordinary API calls.
 */
export const REFRESH_COOKIE = 'chh_rt';
const COOKIE_PATH = '/api/v1/auth';

function baseOptions(): CookieOptions {
  const domain = env.COOKIE_DOMAIN && env.COOKIE_DOMAIN !== 'localhost' ? env.COOKIE_DOMAIN : undefined;
  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path: COOKIE_PATH,
    ...(domain ? { domain } : {}),
  };
}

export function setRefreshCookie(res: Response, cookie: { value: string; maxAgeMs: number }): void {
  res.cookie(REFRESH_COOKIE, cookie.value, { ...baseOptions(), maxAge: cookie.maxAgeMs });
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE, baseOptions());
}

export function readRefreshCookie(req: Request): string | undefined {
  const cookies = req.cookies as Record<string, string | undefined> | undefined;
  return cookies?.[REFRESH_COOKIE];
}

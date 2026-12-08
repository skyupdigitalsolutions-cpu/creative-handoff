// File: src/lib/human-check/index.ts

import { env, humanCheckMode } from '../../config/env.js';
import { logger } from '../logger.js';

/**
 * Human check for public forms (P-48 step 2): Cloudflare Turnstile. The browser widget gives
 * a one-time token; the server confirms it with Cloudflare before doing anything.
 *
 * HUMAN_CHECK=skip accepts every request (local development only; refused in production). When
 * HUMAN_CHECK isn't set it is turnstile in production and skip elsewhere.
 * If Cloudflare can't be reached the check fails closed, so bots can't get through an outage.
 */

export type HumanCheckResult = 'passed' | 'failed' | 'unavailable';

let warnedSkip = false;

export async function verifyHuman(token: string | undefined, ip: string | null): Promise<HumanCheckResult> {
  if (humanCheckMode === 'skip') {
    if (!warnedSkip) {
      logger.warn('HUMAN_CHECK=skip: public forms accept requests without a bot check');
      warnedSkip = true;
    }
    return 'passed';
  }
  if (!token || token.length > 2048) return 'failed';

  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY ?? '', response: token });
  if (ip) body.set('remoteip', ip);
  try {
    const res = await fetch(env.TURNSTILE_VERIFY_URL, {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      logger.warn({ status: res.status }, 'Turnstile verify returned an error');
      return 'unavailable';
    }
    const data = (await res.json()) as { success?: boolean; 'error-codes'?: string[] };
    if (data.success === true) return 'passed';
    logger.info({ errors: data['error-codes'] }, 'Turnstile check failed');
    return 'failed';
  } catch (error) {
    logger.warn({ err: error }, 'Turnstile verify unreachable');
    return 'unavailable';
  }
}
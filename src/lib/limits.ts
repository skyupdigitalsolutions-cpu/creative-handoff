// File: src/lib/limits.ts

import { RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';

import { serviceUnavailable } from '../errors/http-errors.js';

import { logger } from './logger.js';
import { getRedis } from './redis.js';

/**
 * Counters for business limits that need their own messages (e.g. OTP requests → AU-06),
 * as opposed to the generic API limit middleware (GEN-04).
 * These fail closed: if Redis is down, the action is refused rather than left unlimited.
 */

const limiters = new Map<string, RateLimiterRedis>();

function limiterFor(name: string, points: number, durationSec: number): RateLimiterRedis {
  const id = `${name}:${points}:${durationSec}`;
  let limiter = limiters.get(id);
  if (!limiter) {
    limiter = new RateLimiterRedis({
      storeClient: getRedis(),
      keyPrefix: `lim:${name}`,
      points,
      duration: durationSec,
    });
    limiters.set(id, limiter);
  }
  return limiter;
}

export type LimitResult = { ok: true } | { ok: false; retryAfterSec: number };

/** Counts one use of `key` against `points` per `durationSec`. */
export async function consumeLimit(
  name: string,
  key: string,
  points: number,
  durationSec: number,
): Promise<LimitResult> {
  try {
    await limiterFor(name, points, durationSec).consume(key);
    return { ok: true };
  } catch (rejection) {
    if (rejection instanceof RateLimiterRes) {
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil(rejection.msBeforeNext / 1000)) };
    }
    logger.error({ err: rejection, limit: name }, 'Limit store unavailable');
    throw serviceUnavailable('LIMIT_STORE_UNAVAILABLE', rejection);
  }
}

/** Gives one use back, e.g. when the action failed for a reason that shouldn't count (AU-07). */
export async function refundLimit(
  name: string,
  key: string,
  points: number,
  durationSec: number,
): Promise<void> {
  await limiterFor(name, points, durationSec)
    .reward(key, 1)
    .catch((error: unknown) => logger.warn({ err: error, limit: name }, 'Could not refund limit'));
}

/** Cool-down flags (CFG-07): a key that blocks an action until it expires. */
export async function setCooldown(key: string, reason: string, seconds: number): Promise<void> {
  await getRedis().set(`cooldown:${key}`, reason, 'EX', seconds);
}

export async function getCooldown(key: string): Promise<{ reason: string; retryAfterSec: number } | null> {
  const redis = getRedis();
  const [reason, ttl] = await Promise.all([redis.get(`cooldown:${key}`), redis.ttl(`cooldown:${key}`)]);
  if (!reason || ttl <= 0) return null;
  return { reason, retryAfterSec: ttl };
}

export async function clearCooldown(key: string): Promise<void> {
  await getRedis().del(`cooldown:${key}`);
}

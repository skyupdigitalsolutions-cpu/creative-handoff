// File: src/middleware/rate-limit.ts

import type { Request, RequestHandler } from 'express';
import { RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';

import { cfg } from '../config/cfg.service.js';
import { tooManyRequests } from '../errors/http-errors.js';
import { logger } from '../lib/logger.js';
import { getRedis } from '../lib/redis.js';
import { humanizeWait } from '../utils/duration.js';

/**
 * Redis-backed rate limits (G-18). Over the limit → 429 GEN-04 with the wait time and a
 * Retry-After header. Counters live in Redis, so limits hold across several API instances.
 *
 *   rateLimit({ name: 'otp-email', points: 5, durationSec: 3600, key: (req) => req.body.email })
 */
export interface RateLimitOptions {
  /** Unique name; becomes the Redis key prefix `rl:<name>`. */
  name: string;
  /** Requests allowed per window. A function is re-read on every request, so CFG changes apply. */
  points: number | (() => number);
  durationSec: number | (() => number);
  /** Extra lock-out after the limit is hit (e.g. CFG-07 cool-down). */
  blockDurationSec?: number | (() => number);
  /** What to count by: user ID, IP, email… Return null to skip limiting this request. */
  key: (req: Request) => string | null;
  /**
   * When Redis is unreachable: true lets requests through (general API limits, availability
   * first); false rejects them (security limits such as OTP attempts).
   */
  failOpen?: boolean;
}

const read = (value: number | (() => number) | undefined): number | undefined =>
  typeof value === 'function' ? value() : value;

export function rateLimit(options: RateLimitOptions): RequestHandler {
  let limiter: RateLimiterRedis | undefined;
  let limiterSignature = '';

  const getLimiter = (): RateLimiterRedis => {
    const points = read(options.points) ?? 1;
    const duration = read(options.durationSec) ?? 60;
    const blockDuration = read(options.blockDurationSec) ?? 0;
    const signature = `${points}:${duration}:${blockDuration}`;
    if (!limiter || signature !== limiterSignature) {
      limiter = new RateLimiterRedis({
        storeClient: getRedis(),
        keyPrefix: `rl:${options.name}`,
        points,
        duration,
        blockDuration,
      });
      limiterSignature = signature;
    }
    return limiter;
  };

  return async (req, _res, next) => {
    const key = options.key(req);
    if (key === null) {
      next();
      return;
    }
    try {
      await getLimiter().consume(key);
    } catch (rejection) {
      if (rejection instanceof RateLimiterRes) {
        const retryAfterSec = Math.max(1, Math.ceil(rejection.msBeforeNext / 1000));
        throw tooManyRequests(humanizeWait(retryAfterSec), retryAfterSec);
      }
      // Redis error: decide by failOpen.
      logger.warn({ err: rejection, limiter: options.name }, 'Rate limiter unavailable');
      if (options.failOpen === false) throw tooManyRequests(humanizeWait(60), 60, 'RATE_LIMIT_UNAVAILABLE');
    }
    next();
  };
}

/** Client IP as seen through Nginx (`trust proxy` is set in app.ts). */
export const clientIp = (req: Request): string => req.ip ?? req.socket.remoteAddress ?? 'unknown';

/**
 * General API limit (CFG-72): per signed-in user, or per IP for guests and public routes.
 * Mount after `authenticate` on signed-in routers so it counts per user.
 */
export const apiRateLimit: RequestHandler = rateLimit({
  name: 'api',
  points: () => cfg.get('CFG-72').perUser,
  durationSec: 60,
  key: (req) => (req.auth ? `user:${req.auth.userId}` : null),
  failOpen: true,
});

export const guestRateLimit: RequestHandler = rateLimit({
  name: 'api-guest',
  points: () => cfg.get('CFG-72').perGuestIp,
  durationSec: 60,
  key: (req) => `ip:${clientIp(req)}`,
  failOpen: true,
});

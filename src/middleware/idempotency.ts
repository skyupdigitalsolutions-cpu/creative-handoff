// File: src/middleware/idempotency.ts

import { createHash } from 'node:crypto';

import type { RequestHandler, Response } from 'express';

import { cfg } from '../config/cfg.service.js';
import { AppError } from '../errors/app-error.js';
import { badRequest, conflict } from '../errors/http-errors.js';
import { logger } from '../lib/logger.js';
import { getRedis } from '../lib/redis.js';

import { clientIp } from './rate-limit.js';

/**
 * Double-submit protection (G-08). The frontend sends a new `Idempotency-Key` each time a form
 * is opened, and the same key on every retry of that submission.
 *
 * - First request with a key: runs normally; the response (status + JSON body) is kept for
 *   CFG-71 (24 h).
 * - Same key again: the stored response is replayed without running the action twice
 *   (header `Idempotent-Replayed: true`).
 * - Same key while the first is still running: 409 GEN-01 (try again in a moment).
 * - Same key with a different request (method, URL or body): 422, a client bug.
 * - Server errors (5xx) are not stored, so a genuine retry can succeed.
 *
 * Keys are scoped per signed-in user (or per IP on public routes). Mount after `authenticate`.
 * Requests without the header pass through unchanged.
 */

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

interface StoredInProgress {
  state: 'in_progress';
  fingerprint: string;
}
interface StoredDone {
  state: 'done';
  fingerprint: string;
  status: number;
  body: unknown;
}
type Stored = StoredInProgress | StoredDone;

function fingerprintOf(method: string, url: string, body: unknown): string {
  return createHash('sha256')
    .update(`${method} ${url}\n${JSON.stringify(body ?? null)}`)
    .digest('hex');
}

/** Wraps res.json so the body can be stored once the response finishes. */
function captureJson(res: Response): () => unknown {
  let captured: unknown = null;
  const original = res.json.bind(res);
  res.json = (body: unknown) => {
    captured = body;
    return original(body);
  };
  return () => captured;
}

export const idempotency: RequestHandler = async (req, res, next) => {
  if (!WRITE_METHODS.has(req.method)) {
    next();
    return;
  }
  const key = req.get('idempotency-key');
  if (!key) {
    next();
    return;
  }
  if (!KEY_PATTERN.test(key)) throw badRequest('IDEMPOTENCY_KEY_INVALID', 'GEN-99');

  const scope = req.auth ? `user:${req.auth.userId}` : `ip:${clientIp(req)}`;
  const redisKey = `idem:${scope}:${key}`;
  const fingerprint = fingerprintOf(req.method, req.originalUrl, req.body);
  const ttlSec = cfg.get('CFG-71');
  const redis = getRedis();

  let claimed: string | null;
  try {
    const marker: StoredInProgress = { state: 'in_progress', fingerprint };
    claimed = await redis.set(redisKey, JSON.stringify(marker), 'EX', ttlSec, 'NX');
  } catch (error) {
    // Redis down: keep serving; the frontend's disabled buttons still prevent most double clicks.
    logger.warn({ err: error }, 'Idempotency store unavailable; continuing without it');
    next();
    return;
  }

  if (claimed === null) {
    const raw = await redis.get(redisKey);
    const stored = raw ? (JSON.parse(raw) as Stored) : null;
    if (!stored) {
      // Expired between SET and GET: treat as a conflict so the client retries cleanly.
      throw conflict('IDEMPOTENCY_IN_PROGRESS', 'GEN-01');
    }
    if (stored.fingerprint !== fingerprint) {
      throw new AppError({ status: 422, code: 'IDEMPOTENCY_KEY_REUSED', messageId: 'GEN-99' });
    }
    if (stored.state === 'in_progress') throw conflict('IDEMPOTENCY_IN_PROGRESS', 'GEN-01');

    res.setHeader('Idempotent-Replayed', 'true');
    if (stored.body === null) res.status(stored.status).end();
    else res.status(stored.status).json(stored.body);
    return;
  }

  const getBody = captureJson(res);
  res.on('finish', () => {
    const status = res.statusCode;
    const done: StoredDone = { state: 'done', fingerprint, status, body: getBody() };
    const write =
      status >= 500 ? redis.del(redisKey) : redis.set(redisKey, JSON.stringify(done), 'EX', ttlSec, 'XX');
    write.catch((error: unknown) => logger.warn({ err: error }, 'Could not store idempotent response'));
  });
  next();
};

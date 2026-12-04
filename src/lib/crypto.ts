// File: src/lib/crypto.ts

import { createHmac, hkdfSync, randomInt, timingSafeEqual } from 'node:crypto';

import { env } from '../config/env.js';

/**
 * Hashing for secrets the server must recognise later but never store in plain text:
 * OTP codes (BR-01.2), refresh tokens (BR-03.1), and later invitation and link tokens.
 *
 * Each use gets its own key derived from JWT_REFRESH_SECRET with HKDF, so a leak of one
 * hash type can't be replayed as another, and no extra secrets are needed in .env.
 */
export type HashPurpose = 'otp' | 'refresh-token' | 'invitation-token' | 'link-token';

const keys = new Map<HashPurpose, Buffer>();

function keyFor(purpose: HashPurpose): Buffer {
  let key = keys.get(purpose);
  if (!key) {
    key = Buffer.from(hkdfSync('sha256', env.JWT_REFRESH_SECRET, 'chh-hash-v1', purpose, 32));
    keys.set(purpose, key);
  }
  return key;
}

/** HMAC-SHA256 of `value`, hex-encoded. */
export function hashSecret(purpose: HashPurpose, value: string): string {
  return createHmac('sha256', keyFor(purpose)).update(value).digest('hex');
}

/** Constant-time comparison of two hex hashes (BPD P-01 step 7). */
export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Uniformly random numeric code, e.g. "048213" (leading zeros kept). */
export function randomDigits(length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += String(randomInt(0, 10));
  return out;
}

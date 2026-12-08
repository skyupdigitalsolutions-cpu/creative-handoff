// File: src/lib/crypto.ts

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';

import { env } from '../config/env.js';

/**
 * Hashing for secrets the server must recognise later but never store in plain text:
 * OTP codes (BR-01.2), refresh tokens (BR-03.1), and later invitation and link tokens.
 *
 * Each use gets its own key derived from JWT_REFRESH_SECRET with HKDF, so a leak of one
 * hash type can't be replayed as another, and no extra secrets are needed in .env.
 */
export type HashPurpose =
  | 'otp'
  | 'refresh-token'
  | 'invitation-token'
  | 'link-token'
  | 'transfer-token'
  | 'transfer-manage-token'
  | 'transfer-link'
  | 'link-pass'
  | 'reviewer-session';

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

// ---------------------------------------------------------------------------------------------
// Reversible encryption for the few secrets that must be shown again (review link tokens,
// P-31 step 5: "stores its hash plus an encrypted copy, so the link can be copied again").
// AES-256-GCM with a key derived like the hash keys. Format: v1.<iv>.<tag>.<ciphertext>.
// ---------------------------------------------------------------------------------------------

let encryptionKey: Buffer | undefined;
function encKey(): Buffer {
  encryptionKey ??= Buffer.from(
    hkdfSync('sha256', env.JWT_REFRESH_SECRET, 'chh-enc-v1', 'link-token-encryption', 32),
  );
  return encryptionKey;
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [
    'v1',
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    data.toString('base64url'),
  ].join('.');
}

export function decryptSecret(sealed: string): string {
  const [version, iv, tag, data] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('Unknown encrypted value format');
  const decipher = createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}
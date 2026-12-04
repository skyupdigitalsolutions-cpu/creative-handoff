// File: tests/helpers/auth.ts

import type { Express } from 'express';
import request from 'supertest';

import { memoryTransport } from '../../src/lib/email/index.js';

/** Reads the newest code emailed to `email` (memory email transport). */
export function lastCodeFor(email: string): string {
  const message = [...memoryTransport.sent].reverse().find((m) => m.to === email);
  const code = message?.text.match(/\b(\d{6})\b/)?.[1];
  if (!code) throw new Error(`No code emailed to ${email}`);
  return code;
}

/** Extracts the refresh cookie value from a response, or null if none was set. */
export function refreshCookieFrom(res: { headers: Record<string, unknown> }): string | null {
  const header = res.headers['set-cookie'];
  const cookies = Array.isArray(header) ? (header as string[]) : [];
  const match = cookies.map((c) => /^chh_rt=([^;]*)/.exec(c)?.[1]).find((v) => v !== undefined);
  return match === undefined || match === '' ? null : decodeURIComponent(match);
}

/** Full P-01 flow through the API: request a code, read it from the email, verify it. */
export async function signInViaApi(app: Express, email: string) {
  const requested = await request(app).post('/api/v1/auth/code').send({ email });
  if (requested.status !== 202) throw new Error(`Code request failed: ${JSON.stringify(requested.body)}`);
  const res = await request(app)
    .post('/api/v1/auth/verify')
    .send({ email, code: lastCodeFor(email) });
  return {
    res,
    token: res.body.accessToken as string,
    cookie: refreshCookieFrom(res),
    auth: { Authorization: `Bearer ${res.body.accessToken as string}` },
  };
}

// File: tests/helpers/fake-turnstile.ts

import { createServer, type Server } from 'node:http';

/**
 * Stand-in for Cloudflare's Turnstile siteverify endpoint, so the human check (P-48 step 2)
 * is tested without the internet. The token "pass" succeeds, anything else fails; mode
 * "down" answers 500 like an outage.
 */
export interface FakeTurnstile {
  readonly calls: { secret: string | null; response: string | null; remoteip: string | null }[];
  setMode(mode: 'normal' | 'down'): void;
  close(): Promise<void>;
}

export async function startFakeTurnstile(port: number): Promise<FakeTurnstile> {
  let mode: 'normal' | 'down' = 'normal';
  const calls: FakeTurnstile['calls'] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const form = new URLSearchParams(body);
      calls.push({
        secret: form.get('secret'),
        response: form.get('response'),
        remoteip: form.get('remoteip'),
      });
      if (mode === 'down') {
        res.writeHead(500).end();
        return;
      }
      const success = form.get('secret') === 'test-secret' && form.get('response') === 'pass';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          success ? { success: true } : { success: false, 'error-codes': ['invalid-input-response'] },
        ),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return {
    calls,
    setMode(next) {
      mode = next;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
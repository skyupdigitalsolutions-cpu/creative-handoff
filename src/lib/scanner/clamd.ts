// File: src/lib/scanner/clamd.ts

import { connect, type Socket } from 'node:net';
import type { Readable } from 'node:stream';

/**
 * Minimal clamd client using the INSTREAM command (P-22). The file is streamed from storage to
 * clamd in chunks; nothing is written to the API's disk.
 *
 * Protocol: "zINSTREAM\0", then chunks of <4-byte big-endian length><bytes>, then a zero-length
 * chunk. clamd answers "stream: OK", "stream: <threat> FOUND" or "<reason> ERROR".
 */

export type ClamdVerdict =
  | { kind: 'clean' }
  | { kind: 'infected'; threat: string }
  /** clamd refused the stream because it exceeds StreamMaxLength (BR-22.2: never "clean"). */
  | { kind: 'too_large' }
  /** Password-protected archive: can't be checked (P-22 limitation → Scan failed). */
  | { kind: 'encrypted'; threat: string };

/** Temporary scanner problem (down, timeout, internal error): the job is retried per CFG-33. */
export class ScannerUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ScannerUnavailableError';
  }
}

const CHUNK_SIZE = 64 * 1024;

export interface ClamdOptions {
  host: string;
  port: number;
  /** Whole-scan time limit (CFG-32). */
  timeoutMs: number;
}

export function parseClamdReply(reply: string): ClamdVerdict {
  const text = reply.replace(/\0/g, '').trim();
  if (/size limit exceeded/i.test(text)) return { kind: 'too_large' };
  if (text.endsWith('ERROR')) throw new ScannerUnavailableError(`clamd error: ${text}`);
  const found = /^(?:stream|[^:]*):\s*(.+)\s+FOUND$/.exec(text);
  if (found?.[1]) {
    const threat = found[1].trim();
    return /^Heuristics\.Encrypted/i.test(threat)
      ? { kind: 'encrypted', threat }
      : { kind: 'infected', threat };
  }
  if (/:\s*OK$/.test(text)) return { kind: 'clean' };
  throw new ScannerUnavailableError(`Unexpected clamd reply: ${text.slice(0, 200)}`);
}

function writeAsync(socket: Socket, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const ok = socket.write(data, (error) => {
      if (error) reject(error);
    });
    if (ok) resolve();
    else socket.once('drain', resolve);
  });
}

/** Streams `input` to clamd and returns its verdict. */
export function scanStream(input: Readable, options: ClamdOptions): Promise<ClamdVerdict> {
  return new Promise<ClamdVerdict>((resolve, reject) => {
    const socket = connect({ host: options.host, port: options.port });
    let reply = '';
    let settled = false;

    const finish = (error: unknown, verdict?: ClamdVerdict) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.destroy();
      socket.destroy();
      if (verdict) resolve(verdict);
      else
        reject(
          error instanceof ScannerUnavailableError
            ? error
            : new ScannerUnavailableError(String(error), { cause: error }),
        );
    };

    const timer = setTimeout(
      () => finish(new ScannerUnavailableError('Malware scan timed out')),
      options.timeoutMs,
    );

    const settleFromReply = () => {
      try {
        finish(null, parseClamdReply(reply));
      } catch (error) {
        finish(error);
      }
    };

    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      reply += chunk;
      if (reply.includes('\0')) settleFromReply();
    });
    socket.on('end', () =>
      reply ? settleFromReply() : finish(new ScannerUnavailableError('clamd closed without a reply')),
    );
    // clamd may close early after "size limit exceeded"; a reply already received wins.
    socket.on('error', (error) => (reply ? settleFromReply() : finish(error)));

    socket.on('connect', () => {
      void (async () => {
        try {
          await writeAsync(socket, Buffer.from('zINSTREAM\0'));
          for await (const chunk of input) {
            const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            for (let offset = 0; offset < data.length && !settled; offset += CHUNK_SIZE) {
              const part = data.subarray(offset, offset + CHUNK_SIZE);
              const header = Buffer.alloc(4);
              header.writeUInt32BE(part.length, 0);
              await writeAsync(socket, Buffer.concat([header, part]));
            }
            if (settled) return;
          }
          await writeAsync(socket, Buffer.alloc(4));
        } catch (error) {
          if (!reply) finish(error);
        }
      })();
    });
  });
}
// File: tests/helpers/fake-clamd.ts

import { createServer, type Server, type Socket } from 'node:net';

import { EICAR } from './fixtures.js';

/**
 * A tiny stand-in for clamd's INSTREAM command, so scan tests run without ClamAV and its
 * 1 GB virus database. It reports the EICAR test string as infected, everything else as clean.
 *
 * Modes force the other answers clamd can give:
 *   error      "… ERROR" (scanner trouble → job retried)
 *   hang       never answers (scan timeout)
 *   encrypted  password-protected archive (→ Scan failed)
 *   size-limit "INSTREAM size limit exceeded" (→ Scan failed)
 *
 * To scan with the real ClamAV from docker compose instead, run the tests with
 * TEST_REAL_CLAMD=1 TEST_CLAMAV_PORT=3310.
 */

export type FakeClamdMode = 'normal' | 'error' | 'hang' | 'encrypted' | 'size-limit';

export interface FakeClamd {
  /** Number of streams received (one per scanned segment). */
  readonly scans: number;
  /** Bytes received per stream, in order. */
  readonly streamSizes: number[];
  setMode(mode: FakeClamdMode): void;
  reset(): void;
  close(): Promise<void>;
}

const COMMAND = Buffer.from('zINSTREAM\0', 'latin1');

export async function startFakeClamd(port: number): Promise<FakeClamd> {
  let mode: FakeClamdMode = 'normal';
  const streamSizes: number[] = [];
  const sockets = new Set<Socket>();

  const reply = (socket: Socket, received: Buffer) => {
    streamSizes.push(received.length);
    switch (mode) {
      case 'hang':
        return;
      case 'error':
        socket.end("stream: Can't allocate memory ERROR\0");
        return;
      case 'size-limit':
        socket.end('INSTREAM size limit exceeded. ERROR\0');
        return;
      case 'encrypted':
        socket.end('stream: Heuristics.Encrypted.Zip FOUND\0');
        return;
      default:
        socket.end(received.includes(EICAR) ? 'stream: Eicar-Test-Signature FOUND\0' : 'stream: OK\0');
    }
  };

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);

    let buffer = Buffer.alloc(0);
    let commandRead = false;
    const chunks: Buffer[] = [];

    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      if (!commandRead) {
        if (buffer.length < COMMAND.length) return;
        if (!buffer.subarray(0, COMMAND.length).equals(COMMAND)) {
          socket.end('UNKNOWN COMMAND\0');
          return;
        }
        commandRead = true;
        buffer = buffer.subarray(COMMAND.length);
      }
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);
        if (length === 0) {
          reply(socket, Buffer.concat(chunks));
          buffer = Buffer.alloc(0);
          return;
        }
        if (buffer.length < 4 + length) return;
        chunks.push(buffer.subarray(4, 4 + length));
        buffer = buffer.subarray(4 + length);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  return {
    get scans() {
      return streamSizes.length;
    },
    streamSizes,
    setMode(next) {
      mode = next;
    },
    reset() {
      mode = 'normal';
      streamSizes.length = 0;
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
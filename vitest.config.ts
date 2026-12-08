// File: vitest.config.ts

import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

import { defineConfig } from 'vitest/config';

/**
 * Tests use the same MongoDB, Redis and storage servers as your .env, but never the same data:
 *   MongoDB → database "chh_test" (instead of the one in MONGODB_URI)
 *   Redis   → database 15 (instead of the one in REDIS_URL)
 *   Storage → bucket "chh-test" (instead of STORAGE_BUCKET)
 * So if you change a port in .env, the tests follow automatically.
 *
 * Override without editing anything (PowerShell):
 *   $env:TEST_MONGODB_URI = "mongodb://localhost:27017/chh_test?replicaSet=rs0"
 *   $env:TEST_REDIS_URL   = "redis://localhost:6390/15"
 */
const dotenv: Record<string, string | undefined> = existsSync('.env')
  ? parseEnv(readFileSync('.env', 'utf8'))
  : {};

function withPath(url: string | undefined, fallback: string, path: string): string {
  try {
    const parsed = new URL(url ?? fallback);
    parsed.pathname = path;
    return parsed.toString();
  } catch {
    return fallback;
  }
}

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI ??
  withPath(dotenv.MONGODB_URI, 'mongodb://localhost:27017/chh_test?replicaSet=rs0', '/chh_test');

const TEST_REDIS_URL =
  process.env.TEST_REDIS_URL ?? withPath(dotenv.REDIS_URL, 'redis://localhost:6379/15', '/15');

/** Storage: same RustFS/R2 as .env, but its own bucket "chh-test" (created by the tests). */
const TEST_STORAGE = {
  STORAGE_ENDPOINT: process.env.TEST_STORAGE_ENDPOINT ?? dotenv.STORAGE_ENDPOINT ?? 'http://localhost:9000',
  STORAGE_REGION: dotenv.STORAGE_REGION ?? 'us-east-1',
  STORAGE_FORCE_PATH_STYLE: 'true',
  STORAGE_ACCESS_KEY: dotenv.STORAGE_ACCESS_KEY ?? 'rustfsadmin',
  STORAGE_SECRET_KEY: dotenv.STORAGE_SECRET_KEY ?? 'rustfsadmin',
  STORAGE_BUCKET: 'chh-test',
  STORAGE_QUARANTINE_BUCKET: 'chh-test-quarantine',
};

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Database tests share one test database, so test files run one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // Env is validated at import time, so test values are set before any test file loads.
    // The test database name must end in "_test"; tests/helpers/db.ts refuses anything else.
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      MONGODB_URI: TEST_MONGODB_URI,
      REDIS_URL: TEST_REDIS_URL,
      APP_URL: 'http://localhost:5173',
      SWAGGER_ENABLED: 'true',
      JWT_SECRET: 'test-access-secret-0123456789abcdefghijklmnopqrstuvwxyz',
      JWT_REFRESH_SECRET: 'test-refresh-secret-0123456789abcdefghijklmnopqrstuvwxyz',
      EMAIL_TRANSPORT: 'memory',
      ...TEST_STORAGE,
      // A small fake clamd (tests/helpers/fake-clamd.ts) listens here. Set TEST_REAL_CLAMD=1 and
      // TEST_CLAMAV_PORT=3310 to scan with the real ClamAV from docker compose instead.
      MALWARE_SCANNER: 'clamav',
      CLAMAV_HOST: '127.0.0.1',
      CLAMAV_PORT: process.env.TEST_CLAMAV_PORT ?? '3399',
      // 1 MB, so the "too large" and video-segment paths run with small test files.
      CLAMAV_STREAM_MAX_MB: '1',
      // Upload start still accepts normal-sized test files of every type.
      UPLOAD_NON_VIDEO_MAX_MB: '2000',
      // Public transfer human check: a fake Turnstile server (tests/helpers/fake-turnstile.ts).
      HUMAN_CHECK: 'turnstile',
      TURNSTILE_SECRET_KEY: 'test-secret',
      TURNSTILE_VERIFY_URL: 'http://127.0.0.1:3398/siteverify',
    },
    restoreMocks: true,
  },
});
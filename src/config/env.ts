// File: src/config/env.ts

import { z } from 'zod';

/**
 * Environment variables, validated once at startup.
 * The process refuses to boot if a required value is missing or malformed.
 *
 * Values marked "later" are optional until the module that needs them lands;
 * they become required in that week (see the backend build plan).
 */

// Treat empty strings from .env files as "not set".
const optionalString = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional());
const optionalUrl = z.preprocess((v) => (v === '' ? undefined : v), z.url().optional());

const booleanFlag = (defaultValue: boolean) =>
  z.preprocess(
    (v) =>
      typeof v === 'string' && v !== ''
        ? v.toLowerCase() === 'true'
        : typeof v === 'boolean'
          ? v
          : defaultValue,
    z.boolean(),
  );

const EnvSchema = z.object({
  // ---------- App ----------
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  APP_URL: z.string().min(1).default('http://localhost:5173'),
  API_URL: z.url().default('http://localhost:4000'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SWAGGER_ENABLED: booleanFlag(true),
  SUPPORT_EMAIL: z.email().default('support@creativehandoffhub.in'),

  // ---------- Database / Redis (required from Day 1) ----------
  MONGODB_URI: z.string({ error: 'MONGODB_URI is required' }).min(1, 'MONGODB_URI is required'),
  REDIS_URL: z.string({ error: 'REDIS_URL is required' }).min(1, 'REDIS_URL is required'),

  // ---------- Auth (required from Week 1 Day 2) ----------
  // At least 32 characters each; generate with the command in .env.example.
  JWT_SECRET: z
    .string({ error: 'JWT_SECRET is required (see .env.example)' })
    .min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_REFRESH_SECRET: z
    .string({ error: 'JWT_REFRESH_SECRET is required (see .env.example)' })
    .min(32, 'JWT_REFRESH_SECRET must be at least 32 characters'),
  LINK_TOKEN_ENCRYPTION_KEY: optionalString,
  COOKIE_DOMAIN: optionalString,

  // ---------- Storage (Cloudflare R2 in production, RustFS locally) ----------
  // Uploads and downloads answer 503 until these are set.
  STORAGE_ENDPOINT: optionalUrl,
  STORAGE_REGION: z.string().default('auto'),
  // RustFS needs path-style addresses (http://host:9000/bucket/key); R2 works either way.
  STORAGE_FORCE_PATH_STYLE: booleanFlag(true),
  STORAGE_ACCESS_KEY: optionalString,
  STORAGE_SECRET_KEY: optionalString,
  STORAGE_BUCKET: optionalString,
  STORAGE_QUARANTINE_BUCKET: optionalString,

  // ---------- Malware scanning (P-22) ----------
  // clamav = scan with clamd (required in production) · skip = treat every file as clean.
  // "skip" exists only for machines that can't run the ClamAV container; never use it on a server.
  MALWARE_SCANNER: z.enum(['clamav', 'skip']).default('clamav'),
  CLAMAV_HOST: z.string().default('localhost'),
  CLAMAV_PORT: z.coerce.number().int().default(3310),
  // Must equal StreamMaxLength in infra/clamav/clamd.conf. ClamAV can't scan more than 2 GB at once.
  CLAMAV_STREAM_MAX_MB: z.coerce.number().int().min(1).max(2000).default(2000),
  // Largest non-video file accepted at upload start (MB). Videos are scanned in parts, so only
  // they may be larger. Defaults to CLAMAV_STREAM_MAX_MB; leave it unset outside tests.
  UPLOAD_NON_VIDEO_MAX_MB: z.coerce.number().int().min(1).max(2000).optional(),

  // ---------- Media tools (previews) ----------
  // Leave as-is when ffmpeg/ffprobe are on PATH; otherwise give the full path to each .exe.
  FFMPEG_PATH: z.string().min(1).default('ffmpeg'),
  FFPROBE_PATH: z.string().min(1).default('ffprobe'),

  // ---------- Email ----------
  // console: print emails to the log (local development) · smtp: send through EMAIL_HOST ·
  // memory: keep them in memory (tests only)
  EMAIL_TRANSPORT: z.enum(['console', 'smtp', 'memory']).default('console'),
  EMAIL_HOST: optionalString,
  EMAIL_PORT: z.coerce.number().int().default(587),
  EMAIL_USER: optionalString,
  EMAIL_PASSWORD: optionalString,
  EMAIL_FROM: optionalString,

  // ---------- Bot check for Public Quick Transfer (P-48) ----------
  // turnstile = verify with Cloudflare Turnstile (required in production) · skip = accept every
  // request (local development without a Turnstile site; per-IP limits still apply).
  // Not set: turnstile in production, skip otherwise.
  HUMAN_CHECK: z.enum(['turnstile', 'skip']).optional(),
  TURNSTILE_SECRET_KEY: optionalString,
  // Only tests point this somewhere else.
  TURNSTILE_VERIFY_URL: z.url().default('https://challenges.cloudflare.com/turnstile/v0/siteverify'),

  // ---------- Payments (later: Week 4) ----------
  RAZORPAY_KEY_ID: optionalString,
  RAZORPAY_KEY_SECRET: optionalString,
  RAZORPAY_WEBHOOK_SECRET: optionalString,

  // ---------- Monitoring ----------
  SENTRY_DSN: optionalUrl,
});

export type Env = z.infer<typeof EnvSchema>;

function loadEnv(): Env {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    // The logger depends on env, so write directly to stderr here.
    process.stderr.write(`\nInvalid environment configuration:\n${lines.join('\n')}\n\n`);
    process.exit(1);
  }
  const data = parsed.data;
  if (data.NODE_ENV === 'production' && data.EMAIL_TRANSPORT !== 'smtp') {
    process.stderr.write(
      '\nInvalid environment configuration:\n  - EMAIL_TRANSPORT must be smtp in production\n\n',
    );
    process.exit(1);
  }
  if (data.NODE_ENV === 'production' && data.MALWARE_SCANNER !== 'clamav') {
    process.stderr.write(
      '\nInvalid environment configuration:\n  - MALWARE_SCANNER must be clamav in production\n\n',
    );
    process.exit(1);
  }
  if (data.NODE_ENV === 'production' && data.HUMAN_CHECK === 'skip') {
    process.stderr.write(
      '\nInvalid environment configuration:\n  - HUMAN_CHECK must be turnstile in production\n\n',
    );
    process.exit(1);
  }
  const humanCheck = data.HUMAN_CHECK ?? (data.NODE_ENV === 'production' ? 'turnstile' : 'skip');
  if (humanCheck === 'turnstile' && !data.TURNSTILE_SECRET_KEY && data.NODE_ENV !== 'test') {
    process.stderr.write(
      '\nInvalid environment configuration:\n  - TURNSTILE_SECRET_KEY is required when HUMAN_CHECK=turnstile (use HUMAN_CHECK=skip locally)\n\n',
    );
    process.exit(1);
  }
  if (data.EMAIL_TRANSPORT === 'smtp' && (!data.EMAIL_HOST || !data.EMAIL_FROM)) {
    process.stderr.write(
      '\nInvalid environment configuration:\n  - EMAIL_HOST and EMAIL_FROM are required when EMAIL_TRANSPORT=smtp\n\n',
    );
    process.exit(1);
  }
  return Object.freeze(data);
}

export const env: Env = loadEnv();

export const isProduction = env.NODE_ENV === 'production';

/** Bot check in use for public forms (P-48): Turnstile in production unless set otherwise. */
export const humanCheckMode: 'turnstile' | 'skip' = env.HUMAN_CHECK ?? (isProduction ? 'turnstile' : 'skip');
export const isTest = env.NODE_ENV === 'test';
export const isDevelopment = env.NODE_ENV === 'development';

/** Allowed browser origins for CORS. APP_URL may hold a comma-separated list. */
export const allowedOrigins: string[] = env.APP_URL.split(',').map((o) => o.trim().replace(/\/$/, ''));
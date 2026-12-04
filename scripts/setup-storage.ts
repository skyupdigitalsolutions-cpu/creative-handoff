// File: scripts/setup-storage.ts

import { CreateBucketCommand, HeadBucketCommand, PutBucketCorsCommand, S3Client } from '@aws-sdk/client-s3';

import { allowedOrigins, env } from '../src/config/env.js';

/**
 * Creates the storage buckets and sets CORS so browsers can upload parts directly (BR-21.3).
 * Run once per environment (safe to repeat):  npm run storage:setup
 *
 * Locally this prepares MinIO. On Cloudflare R2 you can also set the same CORS rule in the
 * dashboard: allow PUT/GET/HEAD from the web app's origin and expose the ETag header.
 */
if (!env.STORAGE_ENDPOINT || !env.STORAGE_ACCESS_KEY || !env.STORAGE_SECRET_KEY || !env.STORAGE_BUCKET) {
  console.error(
    'Set STORAGE_ENDPOINT, STORAGE_ACCESS_KEY, STORAGE_SECRET_KEY and STORAGE_BUCKET in .env first.',
  );
  process.exit(1);
}

const client = new S3Client({
  endpoint: env.STORAGE_ENDPOINT,
  region: env.STORAGE_REGION,
  forcePathStyle: env.STORAGE_FORCE_PATH_STYLE,
  credentials: { accessKeyId: env.STORAGE_ACCESS_KEY, secretAccessKey: env.STORAGE_SECRET_KEY },
});

const buckets = [env.STORAGE_BUCKET, env.STORAGE_QUARANTINE_BUCKET].filter((b): b is string => Boolean(b));

for (const bucket of buckets) {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    console.log(`Bucket ${bucket}: exists`);
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    console.log(`Bucket ${bucket}: created`);
  }
}

try {
  await client.send(
    new PutBucketCorsCommand({
      Bucket: env.STORAGE_BUCKET,
      CORSConfiguration: {
        CORSRules: [
          {
            AllowedOrigins: allowedOrigins,
            AllowedMethods: ['PUT', 'GET', 'HEAD'],
            AllowedHeaders: ['*'],
            ExposeHeaders: ['ETag'],
            MaxAgeSeconds: 3600,
          },
        ],
      },
    }),
  );
  console.log(`CORS set on ${env.STORAGE_BUCKET} for ${allowedOrigins.join(', ')}`);
} catch (error) {
  // MinIO allows all origins and exposes ETag by default, and may not support this call.
  console.log(`CORS not set by API (${(error as Error).name}); MinIO's default CORS already allows uploads.`);
}
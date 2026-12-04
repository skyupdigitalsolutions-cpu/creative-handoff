// File: tests/helpers/storage.ts

import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';

/**
 * Makes sure the test buckets exist in RustFS (docker compose) before upload tests run.
 * Uses the STORAGE_* values vitest.config.ts sets ("chh-test" and "chh-test-quarantine").
 */
export async function ensureTestBucket(): Promise<void> {
  const client = new S3Client({
    endpoint: process.env.STORAGE_ENDPOINT,
    region: process.env.STORAGE_REGION,
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.STORAGE_ACCESS_KEY ?? '',
      secretAccessKey: process.env.STORAGE_SECRET_KEY ?? '',
    },
  });
  const buckets = [process.env.STORAGE_BUCKET ?? 'chh-test', process.env.STORAGE_QUARANTINE_BUCKET];
  for (const bucket of buckets) {
    if (!bucket) continue;
    try {
      await client.send(new HeadBucketCommand({ Bucket: bucket }));
    } catch {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
    }
  }
  client.destroy();
}
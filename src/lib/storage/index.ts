// File: src/lib/storage/index.ts

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import { env } from '../../config/env.js';
import { serviceUnavailable } from '../../errors/http-errors.js';
import { logger } from '../logger.js';

/**
 * Object storage (Cloudflare R2 in production, MinIO locally) through the S3 API.
 *
 * File bytes never pass through the API (NFR-03): the browser uploads parts straight to the
 * bucket with presigned addresses, and downloads use presigned addresses too.
 * The bucket's CORS must allow PUT from the web app and expose the ETag header (BR-21.3).
 */

let client: S3Client | undefined;

function config() {
  const { STORAGE_ENDPOINT, STORAGE_ACCESS_KEY, STORAGE_SECRET_KEY, STORAGE_BUCKET } = env;
  if (!STORAGE_ENDPOINT || !STORAGE_ACCESS_KEY || !STORAGE_SECRET_KEY || !STORAGE_BUCKET) {
    logger.error('Object storage is not configured (STORAGE_* in .env)');
    throw serviceUnavailable('STORAGE_NOT_CONFIGURED');
  }
  return {
    endpoint: STORAGE_ENDPOINT,
    accessKeyId: STORAGE_ACCESS_KEY,
    secretAccessKey: STORAGE_SECRET_KEY,
    bucket: STORAGE_BUCKET,
  };
}

function s3(): { client: S3Client; bucket: string } {
  const c = config();
  client ??= new S3Client({
    endpoint: c.endpoint,
    region: env.STORAGE_REGION,
    forcePathStyle: env.STORAGE_FORCE_PATH_STYLE,
    credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey },
    // R2 and MinIO don't need the newer default checksum headers, and presigned part URLs
    // must not require them from the browser.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return { client: client, bucket: c.bucket };
}

export function isStorageConfigured(): boolean {
  return Boolean(
    env.STORAGE_ENDPOINT && env.STORAGE_ACCESS_KEY && env.STORAGE_SECRET_KEY && env.STORAGE_BUCKET,
  );
}

/** Wraps provider errors: logged in full, shown to users as GEN-99 with a reference (P-21). */
async function call<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    logger.error({ err: error, operation }, 'Storage request failed');
    throw error;
  }
}

export async function createMultipartUpload(key: string, contentType: string): Promise<string> {
  const { client: c, bucket } = s3();
  const result = await call('createMultipartUpload', () =>
    c.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType })),
  );
  if (!result.UploadId) throw new Error('Storage returned no upload ID');
  return result.UploadId;
}

export async function presignUploadPart(
  key: string,
  uploadId: string,
  partNumber: number,
  expiresInSec: number,
) {
  const { client: c, bucket } = s3();
  return getSignedUrl(
    c,
    new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }),
    {
      expiresIn: expiresInSec,
    },
  );
}

export interface StoredPart {
  partNumber: number;
  etag: string;
  size: number;
}

/** Parts already in storage, for resuming after a refresh (UP-08). */
export async function listUploadedParts(key: string, uploadId: string): Promise<StoredPart[]> {
  const { client: c, bucket } = s3();
  const parts: StoredPart[] = [];
  let marker: string | undefined;
  do {
    const page = await call('listParts', () =>
      c.send(
        new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker }),
      ),
    );
    for (const p of page.Parts ?? []) {
      if (p.PartNumber && p.ETag) parts.push({ partNumber: p.PartNumber, etag: p.ETag, size: p.Size ?? 0 });
    }
    marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
  } while (marker);
  return parts;
}

export async function completeMultipartUpload(
  key: string,
  uploadId: string,
  parts: { partNumber: number; etag: string }[],
): Promise<string | undefined> {
  const { client: c, bucket } = s3();
  const result = await call('completeMultipartUpload', () =>
    c.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
      }),
    ),
  );
  return result.ETag;
}

/** Abort is best-effort: an already-gone upload is fine. */
export async function abortMultipartUpload(key: string, uploadId: string): Promise<void> {
  const { client: c, bucket } = s3();
  await c
    .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
    .catch((error: unknown) => {
      logger.warn({ err: error, key }, 'Abort multipart upload failed (may already be gone)');
    });
}

export async function headObject(key: string): Promise<{ size: number; etag: string | undefined } | null> {
  const { client: c, bucket } = s3();
  try {
    const result = await c.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return { size: result.ContentLength ?? 0, etag: result.ETag };
  } catch (error) {
    if ((error as { name?: string }).name === 'NotFound') return null;
    throw error;
  }
}

/** First bytes of an object, to check its real type (FF-11). */
export async function readHead(key: string, bytes = 64): Promise<Buffer> {
  const { client: c, bucket } = s3();
  const result = await call('readHead', () =>
    c.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${bytes - 1}` })),
  );
  const body = result.Body;
  if (!body) return Buffer.alloc(0);
  return Buffer.from(await body.transformToByteArray());
}

export async function deleteObject(key: string): Promise<void> {
  const { client: c, bucket } = s3();
  await c.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })).catch((error: unknown) => {
    logger.warn({ err: error, key }, 'Delete object failed');
  });
}
// File: src/lib/storage/index.ts

import type { Readable } from 'node:stream';

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import { env } from '../../config/env.js';
import { serviceUnavailable } from '../../errors/http-errors.js';
import { logger } from '../logger.js';

/**
 * Object storage (Cloudflare R2 in production, RustFS locally) through the S3 API.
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
    // R2 and RustFS don't need the newer default checksum headers, and presigned part URLs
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

// ---------------------------------------------------------------------------------------------
// Reading, writing derivatives, presigned reads (P-22, P-24)
// ---------------------------------------------------------------------------------------------

/** Thrown when an object that should exist is missing. */
export class ObjectNotFoundError extends Error {
  constructor(key: string) {
    super(`Object not found: ${key}`);
    this.name = 'ObjectNotFoundError';
  }
}

const isMissing = (error: unknown) => {
  const name = (error as { name?: string }).name;
  return name === 'NoSuchKey' || name === 'NotFound';
};

/** Streams an object, or a byte range of it (`end` is inclusive), from the main or quarantine bucket. */
export async function getObjectStream(
  key: string,
  options: { start?: number; end?: number; bucket?: 'main' | 'quarantine' } = {},
): Promise<Readable> {
  const { client: c, bucket } = s3();
  const target = options.bucket === 'quarantine' ? quarantineBucket() : bucket;
  const range =
    options.start !== undefined
      ? `bytes=${options.start}-${options.end !== undefined ? options.end : ''}`
      : undefined;
  try {
    const result = await c.send(new GetObjectCommand({ Bucket: target, Key: key, Range: range }));
    if (!result.Body) throw new Error('Storage returned no body');
    return result.Body as Readable;
  } catch (error) {
    if (isMissing(error)) throw new ObjectNotFoundError(key);
    throw error;
  }
}

/** Reads a whole object into memory. Only for files known to be small (image/PDF previews). */
export async function readObject(key: string): Promise<Buffer> {
  const stream = await getObjectStream(key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

/** Writes a small generated file (thumbnails, previews). Overwrites, so re-running a job is harmless. */
export async function putObject(key: string, body: Buffer, contentType: string): Promise<void> {
  const { client: c, bucket } = s3();
  await call('putObject', () =>
    c.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType })),
  );
}

/**
 * Short-lived read address (CFG-31). Callers must only ask for Available versions (BR-22.1).
 * `downloadName` makes browsers save the file under its original name (BR-21.4).
 */
export async function presignGetObject(
  key: string,
  expiresInSec: number,
  options: { downloadName?: string } = {},
): Promise<string> {
  const { client: c, bucket } = s3();
  const disposition = options.downloadName
    ? `attachment; filename*=UTF-8''${encodeURIComponent(options.downloadName)}`
    : undefined;
  return getSignedUrl(
    c,
    new GetObjectCommand({ Bucket: bucket, Key: key, ResponseContentDisposition: disposition }),
    {
      expiresIn: expiresInSec,
    },
  );
}

// ---------------------------------------------------------------------------------------------
// Quarantine (P-22 step 3): a bucket no download address is ever issued for
// ---------------------------------------------------------------------------------------------

function quarantineBucket(): string {
  return env.STORAGE_QUARANTINE_BUCKET ?? s3().bucket;
}

export function hasQuarantineBucket(): boolean {
  return Boolean(env.STORAGE_QUARANTINE_BUCKET);
}

/**
 * Moves an infected file out of reach: copy to the quarantine bucket under the same key, then
 * delete the original. Without a quarantine bucket the original is simply deleted.
 * Returns the quarantine key, or null when nothing was kept. Safe to call twice.
 */
export async function moveToQuarantine(key: string): Promise<string | null> {
  const { client: c, bucket } = s3();
  if (!hasQuarantineBucket()) {
    await deleteObject(key);
    return null;
  }
  try {
    await c.send(
      new CopyObjectCommand({
        Bucket: quarantineBucket(),
        Key: key,
        CopySource: `${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`,
      }),
    );
  } catch (error) {
    // Already moved by an earlier run of the same job.
    if (!isMissing(error)) throw error;
    if (!(await existsInQuarantine(key))) throw error;
  }
  await deleteObject(key);
  return key;
}

export async function existsInQuarantine(key: string): Promise<boolean> {
  if (!hasQuarantineBucket()) return false;
  const { client: c } = s3();
  try {
    await c.send(new HeadObjectCommand({ Bucket: quarantineBucket(), Key: key }));
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export async function deleteFromQuarantine(key: string): Promise<void> {
  const { client: c } = s3();
  await c.send(new DeleteObjectCommand({ Bucket: quarantineBucket(), Key: key })).catch((error: unknown) => {
    logger.warn({ err: error, key }, 'Delete from quarantine failed');
  });
}

/**
 * Deletes an object and reports failures (purge jobs, P-20 / P-28): the database rows are
 * removed only after their files are gone, so a storage error must stop the purge and let the
 * next run try again. Deleting a missing object is not an error.
 */
export async function deleteObjectOrThrow(
  key: string,
  bucket: 'main' | 'quarantine' = 'main',
): Promise<void> {
  const { client: c, bucket: main } = s3();
  await c.send(new DeleteObjectCommand({ Bucket: bucket === 'main' ? main : quarantineBucket(), Key: key }));
}
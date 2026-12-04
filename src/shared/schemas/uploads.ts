// File: src/shared/schemas/uploads.ts

import { z } from 'zod';

import { recordIdField } from './fields.js';

/** Request bodies for uploads (P-21). File rules themselves are checked in the service. */

export const StartUploadBody = z.object({
  projectId: recordIdField,
  folderId: recordIdField.nullable().optional(),
  fileName: z.string({ error: 'FD-17' }).trim().min(1, { error: 'FD-17' }),
  sizeBytes: z.number({ error: 'FD-19' }).int().min(0),
  /** File.lastModified from the browser, to match the same file on resume (UP-09). */
  fileLastModified: z.number().int().optional(),
});

export const UploadParams = z.object({ slug: z.string(), sessionId: recordIdField });

export const PartUrlsBody = z.object({
  /** Leave out to get addresses for every part not uploaded yet. */
  partNumbers: z.array(z.number().int().min(1).max(10_000)).max(10_000).optional(),
});

// File: src/shared/schemas/uploads.ts

import { z } from 'zod';

import { msg, recordIdField } from './fields.js';

/** Request bodies for uploads (P-21). File rules themselves are checked in the service. */

export const StartUploadBody = z
  .object({
    /** The project for a new asset. Not needed for a new version (the asset's project is used). */
    projectId: recordIdField.optional(),
    folderId: recordIdField.nullable().optional(),
    /** P-41: upload a new version of this asset instead of creating a new asset. */
    assetId: recordIdField.optional(),
    /** P-41 step 2: the user accepted VR-02 (the file kind differs from the current version). */
    confirmKindChange: z.boolean().optional().default(false),
    /** P-41 step 3: the VR-03 checkbox, ticked by default. */
    notifyReviewers: z.boolean().optional().default(true),
    fileName: z.string({ error: 'FD-17' }).trim().min(1, { error: 'FD-17' }),
    sizeBytes: z.number({ error: 'FD-19' }).int().min(0),
    /** File.lastModified from the browser, to match the same file on resume (UP-09). */
    fileLastModified: z.number().int().optional(),
  })
  .refine((b) => Boolean(b.projectId) || Boolean(b.assetId), {
    error: msg('FD-07', { Field: 'Project' }),
    path: ['projectId'],
  });

export const UploadParams = z.object({ slug: z.string(), sessionId: recordIdField });

export const PartUrlsBody = z.object({
  /** Leave out to get addresses for every part not uploaded yet. */
  partNumbers: z.array(z.number().int().min(1).max(10_000)).max(10_000).optional(),
});
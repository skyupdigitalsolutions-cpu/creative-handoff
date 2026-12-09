// File: src/modules/uploads/uploads.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { PROCESSING_STATES, UPLOAD_SESSION_STATES } from '../../shared/enums/index.js';
import { PartUrlsBody, StartUploadBody } from '../../shared/schemas/uploads.js';
import { bearerAuth } from '../workspaces/workspace-context.openapi.js';

const security = [{ [bearerAuth.name]: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const slug = z.object({ slug: z.string() });
const sessionParams = slug.extend({ sessionId: z.string() });
const Notice = z.object({
  messageId: z.string(),
  message: z.string(),
  params: z.record(z.string(), z.unknown()),
});

const PartUrl = z.object({
  partNumber: z.number().int(),
  url: z.string().openapi({ description: 'PUT the part bytes here; keep the ETag response header.' }),
});

const UploadSessionSchema = registry.register(
  'UploadSession',
  z.object({
    sessionId: z.string(),
    assetId: z.string(),
    fileName: z.string(),
    sizeBytes: z.number().int(),
    fileLastModified: z.number().int().nullable(),
    state: z.enum(UPLOAD_SESSION_STATES),
    partSize: z
      .number()
      .int()
      .openapi({ description: 'Every part except the last is exactly this size (BR-21.2).' }),
    partCount: z.number().int(),
    expiresAt: z.string().openapi({ format: 'date-time' }),
  }),
);

const CompletedSchema = registry.register(
  'UploadCompleted',
  z.object({
    asset: z.object({
      id: z.string(),
      name: z.string(),
      projectId: z.string(),
      folderId: z.string().nullable(),
    }),
    version: z.object({
      id: z.string(),
      number: z.number().int(),
      processingState: z.enum(PROCESSING_STATES),
    }),
    isNewVersion: z.boolean().openapi({ description: 'A new version of an existing asset (P-41).' }),
    notice: Notice.nullable().openapi({ description: 'VR-04 for a new version.' }),
    storageNotice: Notice.nullable().openapi({
      description: 'UP-14 when storage passes CFG-64 (Owner/Admin).',
    }),
  }),
);

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/uploads',
  tags: ['Uploads'],
  summary: 'Start uploading one file (P-21): reserves storage and returns presigned part addresses',
  description:
    'Upload each part with PUT to its address (CFG-28 in parallel, CFG-29 retries), then call complete. ' +
    'Bytes never pass through this API. ' +
    'For a new version of an asset (P-41) send assetId instead of projectId: VR-01 at the version limit ' +
    '(CFG-37), VR-02 when the file kind differs (send confirmKindChange: true after the user accepts), ' +
    'and notifyReviewers for the VR-03 checkbox.',
  security,
  request: { params: slug, body: json(StartUploadBody) },
  responses: {
    201: {
      description: 'Session started',
      ...json(z.object({ session: UploadSessionSchema, parts: z.array(PartUrl) })),
    },
    404: errorResponses[404],
    409: {
      ...errorResponses[409],
      description: 'PR-02 project archived; VR-01 version limit; VR-02 different file kind (confirm first)',
    },
    422: {
      ...errorResponses[400],
      description: 'FD-17 / FD-18 / FD-19 / FD-20 file rules; UP-03 not enough storage; BL-09',
    },
    429: { ...errorResponses[429], description: 'UP-02 too many files at once' },
  },
});

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/uploads',
  tags: ['Uploads'],
  summary: 'My unfinished uploads, to resume after a refresh (UP-08)',
  security,
  request: { params: slug },
  responses: {
    200: {
      description: 'Open sessions',
      ...json(z.object({ sessions: z.array(UploadSessionSchema), notice: Notice.nullable() })),
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/uploads/{sessionId}',
  tags: ['Uploads'],
  summary: 'Session status and the parts already uploaded (send only the rest)',
  security,
  request: { params: sessionParams },
  responses: {
    200: {
      description: 'Status',
      ...json(z.object({ session: UploadSessionSchema, uploadedParts: z.array(z.number().int()) })),
    },
    404: errorResponses[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/uploads/{sessionId}/part-urls',
  tags: ['Uploads'],
  summary: 'New part addresses (they expire after CFG-31)',
  security,
  request: { params: sessionParams, body: json(PartUrlsBody) },
  responses: {
    200: {
      description: 'Addresses',
      ...json(z.object({ parts: z.array(PartUrl), uploadedParts: z.array(z.number().int()) })),
    },
    404: errorResponses[404],
    410: { ...errorResponses[404], description: 'UP-10 expired' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/uploads/{sessionId}/complete',
  tags: ['Uploads'],
  summary: 'Finish the upload: checks size and real file type, creates the asset (idempotent)',
  security,
  request: { params: sessionParams },
  responses: {
    200: { description: 'Asset or new version created; scan queued', ...json(CompletedSchema) },
    404: { ...errorResponses[404], description: 'UP-12 project deleted; the asset went to Trash' },
    409: {
      ...errorResponses[409],
      description:
        'UP-06 parts missing; UP-12 project archived; VR-01 reached by uploads that finished first',
    },
    410: { ...errorResponses[404], description: 'UP-10 expired' },
    422: { ...errorResponses[400], description: 'UP-16 incomplete; FD-17 real type differs' },
  },
});

registry.registerPath({
  method: 'delete',
  path: '/w/{slug}/uploads/{sessionId}',
  tags: ['Uploads'],
  summary: 'Cancel an upload (UP-13): discards parts and releases storage',
  security,
  request: { params: sessionParams },
  responses: { 204: { description: 'Cancelled' }, 404: errorResponses[404], 409: errorResponses[409] },
});
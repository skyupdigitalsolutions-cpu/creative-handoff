// File: src/modules/assets/assets.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { PROCESSING_STATES } from '../../shared/enums/index.js';
import { bearerAuth } from '../workspaces/workspace-context.openapi.js';

const security = [{ [bearerAuth.name]: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const versionParams = z.object({ slug: z.string(), assetId: z.string(), versionId: z.string() });
const Notice = z.object({ messageId: z.string(), message: z.string() });

const VersionSchema = registry.register(
  'AssetVersion',
  z.object({
    id: z.string(),
    assetId: z.string(),
    number: z.number().int(),
    fileName: z.string(),
    fileType: z.string(),
    sizeBytes: z.number().int(),
    processingState: z.enum(PROCESSING_STATES),
    isCurrent: z.boolean(),
    notice: Notice.nullable().openapi({
      description: 'PC-04 preparing preview, PC-01 blocked, PC-02 scan failed, PC-03 no preview.',
    }),
    hasPreviewType: z.boolean().openapi({ description: 'False for PSD, AI and ZIP (file-type icon only).' }),
    media: z
      .object({
        width: z.number().nullable(),
        height: z.number().nullable(),
        durationSec: z.number().nullable(),
        codec: z.string().nullable(),
        frameRate: z.number().nullable(),
        pages: z.number().nullable(),
      })
      .nullable(),
    urls: z
      .object({
        thumbnail: z.string().nullable(),
        preview: z.string().nullable(),
        poster: z.string().nullable(),
      })
      .nullable()
      .openapi({ description: 'Short-lived (CFG-31). Only for Available versions (BR-22.1).' }),
    uploadedBy: z.object({ id: z.string(), name: z.string() }),
    createdAt: z.string().openapi({ format: 'date-time' }),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/assets/{assetId}/versions/{versionId}',
  tags: ['Assets'],
  summary: 'Version status and previews (P-22). Poll while the state is uploaded, scanning or processing.',
  security,
  request: { params: versionParams },
  responses: {
    200: { description: 'Version', ...json(z.object({ version: VersionSchema })) },
    404: errorResponses[404],
  },
});

const RetryResult = z.object({
  version: VersionSchema,
  notice: Notice.extend({ params: z.record(z.string(), z.unknown()) }).nullable(),
});

for (const kind of ['scan', 'preview'] as const) {
  registry.registerPath({
    method: 'post',
    path: `/w/{slug}/assets/{assetId}/versions/{versionId}/retry-${kind}`,
    tags: ['Assets'],
    summary:
      kind === 'scan'
        ? 'Retry a failed malware scan (P-23). Owner/Admin, or the uploader.'
        : 'Retry making the preview (P-23). Owner/Admin, or the uploader.',
    security,
    request: { params: versionParams },
    responses: {
      200: { description: 'Nothing to retry (already available)', ...json(RetryResult) },
      202: { description: 'Queued again — PC-06', ...json(RetryResult) },
      403: errorResponses[403],
      404: errorResponses[404],
      409: {
        ...errorResponses[409],
        description:
          kind === 'scan'
            ? 'PC-07 already being checked; PC-01 blocked files cannot be retried; PR-02 project archived'
            : 'PC-07 in progress; PC-01 blocked; PC-02 scan must pass first; PC-03 no preview for this type',
      },
    },
  });
}
// File: src/modules/assets/assets.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { FILE_KINDS, PROCESSING_STATES, REVIEW_STATES } from '../../shared/enums/index.js';
import {
  ListAssetsQuery,
  MoveAssetsBody,
  RenameAssetBody,
  TagAssetsBody,
} from '../../shared/schemas/assets.js';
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

// ---------- P-24 library, P-27 organise, P-28 Trash ----------

const assetParams = z.object({ slug: z.string(), assetId: z.string() });
const projectParams = z.object({ slug: z.string(), projectId: z.string() });
const NoticeWithParams = Notice.extend({ params: z.record(z.string(), z.unknown()) });

const AssetCardSchema = registry.register(
  'AssetCard',
  z.object({
    id: z.string(),
    projectId: z.string(),
    folderId: z.string().nullable(),
    name: z.string(),
    fileKind: z.enum(FILE_KINDS),
    tags: z.array(z.object({ id: z.string(), name: z.string() })),
    latestVersion: z.object({
      id: z.string().nullable(),
      number: z.number().int(),
      label: z.string().openapi({ example: 'V3' }),
      processingState: z.enum(PROCESSING_STATES),
    }),
    currentVersionId: z.string().nullable(),
    thumbnailUrl: z.string().nullable(),
    reviewState: z
      .enum(REVIEW_STATES)
      .nullable()
      .openapi({ description: "Review badge (§4.7): the current version's state." }),
    comments: z.object({ total: z.number().int(), open: z.number().int() }),
    uploadedBy: z.object({ id: z.string(), name: z.string() }),
    createdAt: z.string(),
    updatedAt: z.string(),
    rev: z.number().int(),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/projects/{projectId}/assets',
  tags: ['Assets'],
  summary:
    'Library (P-24): search (name, file name, tags), filters, sort, CFG-19 per page. List filters accept comma-separated values.',
  security,
  request: { params: projectParams, query: ListAssetsQuery },
  responses: {
    200: {
      description:
        'Page of assets. notice is AL-01 (no assets) or AL-02 (nothing matches) on an empty first page.',
      ...json(
        z.object({
          items: z.array(AssetCardSchema),
          nextCursor: z.string().nullable(),
          empty: z.enum(['AL-01', 'AL-02']).nullable(),
          notice: NoticeWithParams.nullable(),
        }),
      ),
    },
    400: { ...errorResponses[400], description: 'FD-32 search too short' },
    404: errorResponses[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/assets/{assetId}',
  tags: ['Assets'],
  summary: 'Asset page (P-24 step 7): card, all versions, and the version shown first.',
  security,
  request: { params: assetParams },
  responses: {
    200: {
      description: 'Asset',
      ...json(
        z.object({
          asset: AssetCardSchema.extend({ readOnly: z.boolean() }),
          versions: z.array(
            z.object({
              id: z.string(),
              number: z.number().int(),
              label: z.string(),
              fileName: z.string(),
              fileType: z.string(),
              sizeBytes: z.number().int(),
              processingState: z.enum(PROCESSING_STATES),
              isCurrent: z.boolean(),
              uploadedBy: z.object({ id: z.string(), name: z.string() }),
              createdAt: z.string(),
            }),
          ),
          shown: VersionSchema.nullable(),
          trashConfirmation: NoticeWithParams.openapi({ description: 'AL-06 text for the delete dialog.' }),
        }),
      ),
    },
    404: errorResponses[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/assets/{assetId}/versions/{versionId}/download',
  tags: ['Assets'],
  summary: 'Download address for the original file (P-24 step 8, BR-24.2). Valid for CFG-31.',
  security,
  request: { params: versionParams },
  responses: {
    200: {
      description: 'Short-lived address',
      ...json(
        z.object({
          url: z.string(),
          fileName: z.string(),
          sizeBytes: z.number().int(),
          expiresAt: z.string(),
        }),
      ),
    },
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'AL-03 not Available yet' },
  },
});

registry.registerPath({
  method: 'patch',
  path: '/w/{slug}/assets/{assetId}',
  tags: ['Assets'],
  summary: 'Rename (P-27). Send the rev you loaded.',
  security,
  request: { params: assetParams, body: json(RenameAssetBody) },
  responses: {
    200: {
      description: 'Saved (GEN-11)',
      ...json(z.object({ asset: AssetCardSchema }).extend(NoticeWithParams.shape)),
    },
    400: errorResponses[400],
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'GEN-05 changed meanwhile; PR-02 project archived' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/projects/{projectId}/assets/move',
  tags: ['Assets'],
  summary: 'Move assets to a folder of the same project, or the root with folderId null (P-27, BR-27.1).',
  security,
  request: { params: projectParams, body: json(MoveAssetsBody) },
  responses: {
    200: {
      description: 'AL-10',
      ...json(z.object({ moved: z.number().int() }).extend(NoticeWithParams.shape)),
    },
    404: { ...errorResponses[404], description: 'An asset or the folder is not in this project' },
    409: errorResponses[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/projects/{projectId}/assets/tags',
  tags: ['Assets'],
  summary: 'Add and remove tags (P-27). Assets that would pass CFG-22 tags are skipped (FD-25).',
  security,
  request: { params: projectParams, body: json(TagAssetsBody) },
  responses: {
    200: {
      description: 'GEN-11, or FD-25 with the skipped assets',
      ...json(
        z
          .object({
            updated: z.number().int(),
            skipped: z.array(z.object({ id: z.string(), name: z.string() })),
          })
          .extend(NoticeWithParams.shape),
      ),
    },
    400: { ...errorResponses[400], description: 'FD-24 tag format' },
    404: errorResponses[404],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/w/{slug}/assets/{assetId}',
  tags: ['Assets'],
  summary: 'Move to Trash (P-28). Members: own uploads without client decisions.',
  security,
  request: { params: assetParams },
  responses: {
    200: {
      description: 'AL-05',
      ...json(
        z
          .object({ id: z.string(), name: z.string(), deletesOn: z.string(), date: z.string() })
          .extend(NoticeWithParams.shape),
      ),
    },
    403: { ...errorResponses[403], description: 'GEN-03 not yours; AL-07 has client decisions' },
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'PR-02 project archived' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/assets/{assetId}/restore',
  tags: ['Assets'],
  summary: 'Restore from Trash (P-28 step 3). Owner, Admin.',
  security,
  request: { params: assetParams },
  responses: {
    200: {
      description: 'AL-08',
      ...json(
        z
          .object({ id: z.string(), name: z.string(), folderId: z.string().nullable() })
          .extend(NoticeWithParams.shape),
      ),
    },
    403: errorResponses[403],
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'AL-09 restore the project first; PR-02 project archived' },
  },
});
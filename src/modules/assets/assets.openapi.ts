// File: src/modules/assets/assets.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { FILE_KINDS, PROCESSING_STATES, REVIEW_STATES } from '../../shared/enums/index.js';
import {
  BulkEditBody,
  ListAssetsQuery,
  MoveAssetsBody,
  RenameAssetBody,
  TagAssetsBody,
  UpdateDetailsBody,
} from '../../shared/schemas/assets.js';
import { SaveUtmBody, UtmValuesBody } from '../../shared/schemas/utm.js';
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
    reviewState: z.enum(REVIEW_STATES),
    isCurrent: z.boolean(),
    isSuperseded: z.boolean().openapi({ description: 'A higher version is current (Superseded badge).' }),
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
              reviewState: z.enum(REVIEW_STATES),
              isCurrent: z.boolean(),
              isSuperseded: z.boolean(),
              uploadedBy: z.object({ id: z.string(), name: z.string() }),
              createdAt: z.string(),
            }),
          ),
          shown: VersionSchema.nullable(),
          versionNotice: NoticeWithParams.nullable().openapi({
            description:
              'VR-07 while the newest version is Blocked or Scan failed and an older one is current.',
          }),
          newVersion: z.object({
            allowed: z.boolean(),
            maxVersions: z.number().int(),
            notice: NoticeWithParams.nullable().openapi({ description: 'VR-01 at the limit (CFG-37).' }),
          }),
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

// ---------- P-25 details, P-30 UTM builder, P-26 bulk edit ----------

const UtmValuesSchema = z.object({
  utm_source: z.string(),
  utm_medium: z.string(),
  utm_campaign: z.string(),
  utm_content: z.string(),
  utm_term: z.string(),
});
const FieldNotice = NoticeWithParams.extend({ field: z.string() });

const DetailsPage = z.object({
  asset: z.object({
    id: z.string(),
    name: z.string(),
    projectId: z.string(),
    reviewState: z.enum(REVIEW_STATES).nullable(),
    readOnly: z.boolean(),
    rev: z.number().int(),
  }),
  details: z.object({
    headline: z.string(),
    primaryText: z.string(),
    description: z.string(),
    cta: z.string().nullable(),
    ctaOther: z.string().nullable(),
    landingUrl: z.string(),
    language: z.string().nullable(),
    platforms: z.array(z.string()),
    format: z.string().nullable(),
    internalNotes: z.string(),
    customFields: z.array(z.object({ name: z.string(), value: z.string() })),
  }),
  tags: z.array(z.string()),
  utm: UtmValuesSchema.extend({
    finalUrl: z.string(),
    templateId: z.string().nullable(),
    savedAt: z.string().nullable(),
    savedBy: z.object({ id: z.string(), name: z.string() }).nullable(),
  }).nullable(),
  media: z
    .object({
      width: z.number().nullable(),
      height: z.number().nullable(),
      durationSec: z.number().nullable(),
      pages: z.number().nullable(),
      source: z.enum(['file', 'manual']),
    })
    .nullable(),
  mediaEditable: z
    .boolean()
    .openapi({ description: 'True for files with no preview: dimensions can be typed (FF-23).' }),
});

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/assets/{assetId}/details',
  tags: ['Assets'],
  summary: 'Details tab (P-25).',
  security,
  request: { params: assetParams },
  responses: { 200: { description: 'Details', ...json(DetailsPage) }, 404: errorResponses[404] },
});

registry.registerPath({
  method: 'put',
  path: '/w/{slug}/assets/{assetId}/details',
  tags: ['Assets'],
  summary:
    'Save details (P-25). Send only the fields that changed, with rev. On an Approved version, changing headline, text, description, CTA or landing URL needs confirmResetApproval (AD-01).',
  security,
  request: { params: assetParams, body: json(UpdateDetailsBody) },
  responses: {
    200: {
      description: 'GEN-11 (+ AD-05 when the final URL was rebuilt); FD-10 as a warning',
      ...json(DetailsPage.extend({ notices: z.array(NoticeWithParams), warnings: z.array(FieldNotice) })),
    },
    400: { ...errorResponses[400], description: 'Field errors: FD-06/07/08/09/23/24/25/29/30, AD-03' },
    404: errorResponses[404],
    409: {
      ...errorResponses[409],
      description: 'AD-01 confirm first; GEN-05 changed meanwhile; PR-02 archived',
    },
  },
});

const UtmPreview = z.object({
  values: UtmValuesSchema,
  finalUrl: z.string().nullable(),
  errors: z.array(FieldNotice),
  adjustments: z.array(FieldNotice).openapi({ description: 'UT-11 per normalised value' }),
  warnings: z.array(FieldNotice).openapi({ description: 'UT-06 (Warn mode)' }),
  replacePrompt: NoticeWithParams.nullable().openapi({ description: 'UT-09' }),
  duplicatePrompt: NoticeWithParams.nullable().openapi({ description: 'UT-10' }),
});

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/assets/{assetId}/utm',
  tags: ['Assets'],
  summary:
    'UTM tab (P-30): saved values, or the default template (or ?templateId=) filled in for this asset.',
  security,
  request: { params: assetParams, query: z.object({ templateId: z.string().optional() }) },
  responses: {
    200: {
      description: 'Builder',
      ...json(
        z.object({
          rules: z.object({
            separator: z.enum(['_', '-']),
            lowerCase: z.boolean(),
            required: z.array(z.string()),
            listMode: z.enum(['off', 'warn', 'block']),
            duplicateWarning: z.boolean(),
            sources: z.array(z.string()),
            mediums: z.array(z.string()),
            templates: z.array(z.object({ id: z.string(), name: z.string(), isDefault: z.boolean() })),
          }),
          landingUrl: z.string(),
          notice: NoticeWithParams.nullable().openapi({
            description: 'UT-05 when the landing URL is missing or invalid',
          }),
          saved: UtmValuesSchema.extend({ finalUrl: z.string() }).nullable(),
          values: UtmValuesSchema,
          templateId: z.string().nullable(),
          finalUrl: z.string().nullable(),
          existingInLandingUrl: z.array(z.string()),
          rev: z.number().int(),
        }),
      ),
    },
    404: errorResponses[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/assets/{assetId}/utm/preview',
  tags: ['Assets'],
  summary: 'Live check while typing (normalised values, final URL, messages). Saves nothing.',
  security,
  request: { params: assetParams, body: json(UtmValuesBody) },
  responses: { 200: { description: 'Check', ...json(UtmPreview) }, 404: errorResponses[404] },
});

registry.registerPath({
  method: 'put',
  path: '/w/{slug}/assets/{assetId}/utm',
  tags: ['Assets'],
  summary:
    'Save the UTM link (P-30). Block-mode values and missing required parameters are refused by every route (BR-30.5).',
  security,
  request: { params: assetParams, body: json(SaveUtmBody) },
  responses: {
    200: {
      description: 'GEN-11',
      ...json(
        z
          .object({ utm: z.unknown(), rev: z.number().int(), notices: z.array(NoticeWithParams) })
          .extend(UtmPreview.pick({ adjustments: true, warnings: true }).shape),
      ),
    },
    400: { ...errorResponses[400], description: 'UT-05, FD-31, UT-07, UT-08, UT-12' },
    404: errorResponses[404],
    409: {
      ...errorResponses[409],
      description: 'UT-09 replace existing tags? UT-10 duplicate? GEN-05 changed meanwhile',
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/projects/{projectId}/assets/bulk',
  tags: ['Assets'],
  summary: 'Bulk edit grid rows (P-26 step 2). ?ids=a,b,c (at most CFG-38).',
  security,
  request: { params: projectParams, query: z.object({ ids: z.string() }) },
  responses: {
    200: { description: 'Rows', ...json(z.object({ rows: z.array(z.unknown()) })) },
    404: errorResponses[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/projects/{projectId}/assets/bulk-edit',
  tags: ['Assets'],
  summary:
    'Save bulk edits (P-26). All cells are checked first: any error saves nothing (BE-02, cells in `fields` as "<assetId>.<column>"). Warnings need confirmWarnings (BE-06); approved assets need confirmResetApproval (BE-05). Rows changed meanwhile are skipped (BE-04).',
  security,
  request: { params: projectParams, body: json(BulkEditBody) },
  responses: {
    200: {
      description: 'BE-03 or BE-04',
      ...json(
        z
          .object({
            saved: z.array(z.object({ assetId: z.string(), rev: z.number().int() })),
            skipped: z.array(z.object({ assetId: z.string(), name: z.string() })),
          })
          .extend(NoticeWithParams.shape),
      ),
    },
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'BE-05 / BE-06 confirm first' },
  },
});
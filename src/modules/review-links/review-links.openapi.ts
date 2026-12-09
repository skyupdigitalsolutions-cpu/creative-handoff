// File: src/modules/review-links/review-links.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import {
  FILE_KINDS,
  REVIEW_LINK_STATES,
  REVIEW_LINK_TARGETS,
  REVIEW_STATES,
} from '../../shared/enums/index.js';
import {
  CreateReviewLinkBody,
  LinkPasswordBody,
  ReviewerIdentityBody,
  UpdateReviewLinkBody,
} from '../../shared/schemas/review-links.js';
import { bearerAuth } from '../workspaces/workspace-context.openapi.js';

const security = [{ [bearerAuth.name]: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const Notice = z.object({
  messageId: z.string(),
  message: z.string(),
  params: z.record(z.string(), z.unknown()),
});
const projectParams = z.object({ slug: z.string(), projectId: z.string() });
const linkParams = projectParams.extend({ linkId: z.string() });
const teamTags = ['Review links'];
const guestTags = ['Review page (guest)'];

const LinkSchema = registry.register(
  'ReviewLink',
  z.object({
    id: z.string(),
    projectId: z.string(),
    name: z.string(),
    targetType: z.enum(REVIEW_LINK_TARGETS),
    assetCount: z.number().int(),
    state: z.enum(REVIEW_LINK_STATES),
    expiresAt: z.string(),
    hasPassword: z.boolean(),
    allowDownload: z.boolean(),
    downloadLimit: z.number().int().nullable(),
    downloadCount: z.number().int(),
    viewCount: z.number().int(),
    lastOpenedAt: z.string().nullable(),
    showDetails: z.boolean(),
    useBranding: z.boolean(),
    brandingAvailable: z.boolean(),
    createdBy: z.object({ id: z.string(), name: z.string() }),
    createdAt: z.string(),
    rev: z.number().int(),
  }),
);
const Skipped = z.array(z.object({ id: z.string(), name: z.string() }));

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/projects/{projectId}/review-links',
  tags: teamTags,
  summary: 'Project → Review links: status, views, downloads, last opened (P-31 step 7).',
  security,
  request: { params: projectParams },
  responses: {
    200: { description: 'Links', ...json(z.object({ items: z.array(LinkSchema) })) },
    404: errorResponses[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/projects/{projectId}/review-links',
  tags: teamTags,
  summary:
    'Create a review link (P-31). Send an Idempotency-Key. Assets not ready are left out (RL-02). The URL is returned here and by …/url.',
  security,
  request: { params: projectParams, body: json(CreateReviewLinkBody) },
  responses: {
    201: {
      description: 'RL-05 (+ RL-02, RL-13)',
      ...json(z.object({ link: LinkSchema, url: z.string(), notices: z.array(Notice), skipped: Skipped })),
    },
    400: { ...errorResponses[400], description: 'FD-06, FD-12/13/14, FD-16, FD-29' },
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'PR-02 project archived' },
    429: errorResponses[429],
  },
});

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/projects/{projectId}/review-links/{linkId}',
  tags: teamTags,
  summary: 'One link, with its selected asset IDs.',
  security,
  request: { params: linkParams },
  responses: {
    200: {
      description: 'Link',
      ...json(z.object({ link: LinkSchema.extend({ assetIds: z.array(z.string()) }) })),
    },
    404: errorResponses[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/projects/{projectId}/review-links/{linkId}/url',
  tags: teamTags,
  summary: 'The full link again, to copy (RL-06).',
  security,
  request: { params: linkParams },
  responses: {
    200: { description: 'URL', ...json(z.object({ url: z.string() }).extend(Notice.shape)) },
    404: errorResponses[404],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/w/{slug}/projects/{projectId}/review-links/{linkId}',
  tags: teamTags,
  summary:
    'Edit (P-32). Owner, Admin, or the Member who created it. A future expiry re-activates an Expired link; a new or removed password signs out its reviewers.',
  security,
  request: { params: linkParams, body: json(UpdateReviewLinkBody) },
  responses: {
    200: {
      description: 'GEN-11',
      ...json(z.object({ link: LinkSchema, skipped: Skipped, notices: z.array(Notice) })),
    },
    400: errorResponses[400],
    403: errorResponses[403],
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'GEN-05 changed meanwhile; GEN-01 revoked' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/projects/{projectId}/review-links/{linkId}/revoke',
  tags: teamTags,
  summary: 'Revoke at once (RL-09). Cannot be undone.',
  security,
  request: { params: linkParams },
  responses: {
    200: { description: 'RL-09', ...json(z.object({ link: LinkSchema }).extend(Notice.shape)) },
    403: errorResponses[403],
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'Already revoked' },
  },
});

// ---------- Guest ----------

const tokenParams = z.object({
  token: z.string().openapi({ description: 'From the review address /r/{token}.' }),
});
const GuestPage = z.object({
  link: z.object({
    name: z.string(),
    projectName: z.string(),
    workspaceName: z.string(),
    expiresAt: z.string(),
    allowDownload: z.boolean(),
    showDetails: z.boolean(),
  }),
  branding: z.object({ logoUrl: z.string().nullable(), brandColour: z.string().nullable() }).nullable(),
  gate: z.enum(['password', 'identity', 'ready']),
  notice: Notice.nullable(),
  reviewer: z
    .object({
      name: z.string(),
      email: z.string(),
      switchLabel: z.string(),
      verified: z.boolean().openapi({ description: 'P-35: email confirmed on this link (CFG-51).' }),
      verifiedUntil: z.string().nullable(),
      verification: z
        .object({ messageId: z.string(), message: z.string() })
        .nullable()
        .openapi({ description: 'DC-01 while not verified.' }),
    })
    .nullable(),
});
const unavailable = { ...errorResponses[404], description: 'RV-03 not available (same for every reason)' };
const expired = { ...errorResponses[404], description: 'HTTP 410: RV-02 expired' };

registry.registerPath({
  method: 'get',
  path: '/review/{token}',
  tags: guestTags,
  summary: 'Open a review link (P-33 steps 1–3): which gate comes next.',
  request: { params: tokenParams },
  responses: { 200: { description: 'Page', ...json(GuestPage) }, 404: unavailable, 410: expired },
});

registry.registerPath({
  method: 'post',
  path: '/review/{token}/password',
  tags: guestTags,
  summary: 'Enter the link password; sets a cookie for this link (RV-04, RV-05).',
  request: { params: tokenParams, body: json(LinkPasswordBody) },
  responses: {
    200: { description: 'Accepted', ...json(GuestPage) },
    401: { ...errorResponses[401], description: 'RV-04 wrong password' },
    404: unavailable,
    429: { ...errorResponses[429], description: 'RV-05 too many attempts (CFG-49)' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/review/{token}/identity',
  tags: guestTags,
  summary: 'Your name and email (RV-06): starts a reviewer session (cookie).',
  request: { params: tokenParams, body: json(ReviewerIdentityBody) },
  responses: {
    201: { description: 'Joined', ...json(GuestPage) },
    400: errorResponses[400],
    401: { ...errorResponses[401], description: 'RV-01 password needed first' },
    404: unavailable,
  },
});

registry.registerPath({
  method: 'post',
  path: '/review/{token}/switch',
  tags: guestTags,
  summary: '"Not {name}? Switch reviewer" (RV-07): ends this browser\'s reviewer session.',
  request: { params: tokenParams },
  responses: { 200: { description: 'Page', ...json(GuestPage) }, 404: unavailable },
});

const ReviewCard = z.object({
  id: z.string(),
  name: z.string(),
  fileKind: z.enum(FILE_KINDS),
  reviewState: z.enum(REVIEW_STATES),
  currentVersion: z.object({ id: z.string(), number: z.number().int(), label: z.string() }),
  thumbnailUrl: z.string().nullable(),
});

registry.registerPath({
  method: 'get',
  path: '/review/{token}/assets',
  tags: guestTags,
  summary: 'Review home grid (P-33 step 4). RV-14 when nothing is ready yet.',
  request: { params: tokenParams },
  responses: {
    200: {
      description: 'Assets',
      ...json(z.object({ items: z.array(ReviewCard), notice: Notice.nullable() })),
    },
    401: { ...errorResponses[401], description: 'RV-01 / RV-06 gate not passed' },
    404: unavailable,
    410: expired,
  },
});

registry.registerPath({
  method: 'get',
  path: '/review/{token}/assets/{assetId}',
  tags: guestTags,
  summary:
    'Viewer (P-33 step 5): preview addresses (videos play the original), versions when CFG-52 is on, notices RV-12 / RV-13. Records a view.',
  request: {
    params: tokenParams.extend({ assetId: z.string() }),
    query: z.object({ versionId: z.string().optional() }),
  },
  responses: {
    200: {
      description: 'Asset',
      ...json(
        z.object({
          asset: z.object({
            id: z.string(),
            name: z.string(),
            fileKind: z.enum(FILE_KINDS),
            reviewState: z.enum(REVIEW_STATES),
          }),
          current: z.object({ id: z.string(), number: z.number().int() }),
          version: z.object({
            id: z.string(),
            number: z.number().int(),
            label: z.string(),
            fileName: z.string(),
            fileType: z.string(),
            fileKind: z.enum(FILE_KINDS),
            sizeBytes: z.number().int(),
            reviewState: z.enum(REVIEW_STATES),
            isCurrent: z.boolean(),
            hasPreview: z.boolean(),
            media: z
              .object({
                width: z.number().nullable(),
                height: z.number().nullable(),
                durationSec: z.number().nullable(),
                pages: z.number().nullable(),
              })
              .nullable(),
            urls: z.object({
              thumbnail: z.string().nullable(),
              preview: z.string().nullable(),
              poster: z.string().nullable(),
              playback: z.string().nullable(),
            }),
            createdAt: z.string(),
          }),
          versions: z.array(
            z.object({
              id: z.string(),
              number: z.number().int(),
              label: z.string(),
              isCurrent: z.boolean(),
              createdAt: z.string(),
            }),
          ),
          canDownload: z.boolean(),
          showDetails: z.boolean(),
          details: z
            .object({
              headline: z.string(),
              primaryText: z.string(),
              description: z.string(),
              cta: z.string().nullable(),
              landingUrl: z.string(),
              finalUrl: z.string(),
              language: z.string().nullable(),
              platforms: z.array(z.string()),
              format: z.string().nullable(),
            })
            .nullable()
            .openapi({
              description: 'Campaign details, when the link shows them. Show as plain text (BR-25.1).',
            }),
          notices: z.array(Notice),
        }),
      ),
    },
    401: errorResponses[401],
    404: { ...errorResponses[404], description: 'RV-08 not part of this review; RV-03' },
    410: expired,
  },
});

registry.registerPath({
  method: 'post',
  path: '/review/{token}/assets/{assetId}/versions/{versionId}/download',
  tags: guestTags,
  summary:
    'Download the original (only if the link allows it). Each address issued counts toward the link limit.',
  request: { params: tokenParams.extend({ assetId: z.string(), versionId: z.string() }) },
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
    403: errorResponses[403],
    404: unavailable,
    429: { ...errorResponses[429], description: 'RV-12 download limit reached' },
  },
});
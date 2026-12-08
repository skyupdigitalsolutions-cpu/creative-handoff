// File: src/modules/workspaces/workspace.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { PLAN_CODES, WORKSPACE_STATES } from '../../shared/enums/index.js';
import { CreateWorkspaceBody, UpdateWorkspaceSettingsBody } from '../../shared/schemas/workspaces.js';

import { bearerAuth } from './workspace-context.openapi.js';

const security = [{ [bearerAuth.name]: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const slugParams = z.object({ slug: z.string() });
const Notice = z.object({ messageId: z.string(), message: z.string() });

const WorkspaceSummarySchema = registry.register(
  'WorkspaceSummary',
  z.object({
    id: z.string(),
    slug: z.string().openapi({ example: 'skyup-creative-k7f2' }),
    name: z.string(),
    logoKey: z.string().nullable(),
    state: z.enum(WORKSPACE_STATES),
  }),
);

const WorkspaceSettingsSchema = registry.register(
  'WorkspaceSettings',
  z.object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    brandColour: z.string().nullable().openapi({ example: '#1A73E8' }),
    logoKey: z.string().nullable(),
    logoUrl: z.string().nullable().openapi({ description: 'Short-lived address of the logo (CFG-31).' }),
    planCode: z.enum(PLAN_CODES),
    rev: z.number().int(),
    brandingActive: z
      .boolean()
      .openapi({ description: 'Branding shows on review pages on Pro and Agency only.' }),
    brandingNotice: Notice.nullable().openapi({ description: 'WS-05 on the Free plan.' }),
    reviewDefaults: z.object({
      defaultLinkExpiryDays: z.number().int(),
      downloadsAllowedByDefault: z.boolean(),
      reviewersSeeOlderVersions: z.boolean(),
      autoTaskOnChangesRequested: z.boolean(),
    }),
    limits: z.object({ maxLinkExpiryDays: z.number().int() }),
  }),
);

registry.registerPath({
  method: 'post',
  path: '/workspaces',
  tags: ['Workspaces'],
  summary: 'Create a workspace (P-07). The creator becomes the Owner on the Free plan.',
  security,
  request: { body: json(CreateWorkspaceBody) },
  responses: {
    201: {
      description: 'Created (WS-03)',
      ...json(z.object({ workspace: WorkspaceSummarySchema }).extend(Notice.shape)),
    },
    400: errorResponses[400],
    409: { ...errorResponses[409], description: 'WS-01 owns the maximum; FD-28 name already used' },
  },
});

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/settings',
  tags: ['Workspaces'],
  summary: 'Workspace settings and review defaults (P-08, Owner and Admin)',
  security,
  request: { params: slugParams },
  responses: {
    200: { description: 'Settings', ...json(WorkspaceSettingsSchema) },
    403: errorResponses[403],
    404: errorResponses[404],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/w/{slug}/settings',
  tags: ['Workspaces'],
  summary: 'Save workspace settings (P-08). Send the rev you loaded.',
  security,
  request: { params: slugParams, body: json(UpdateWorkspaceSettingsBody) },
  responses: {
    200: { description: 'Saved (GEN-11)', ...json(WorkspaceSettingsSchema.extend(Notice.shape)) },
    400: errorResponses[400],
    403: errorResponses[403],
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'GEN-05 changed by someone else; FD-28 name used' },
  },
});

registry.registerPath({
  method: 'put',
  path: '/w/{slug}/settings/logo',
  tags: ['Workspaces'],
  summary:
    'Upload the workspace logo (P-08 step 3). Body: the image bytes. PNG, JPG or WebP, at most CFG-16, at least 64 × 64 (FF-12). Saves at once and returns the new rev.',
  security,
  request: {
    params: slugParams,
    body: {
      content: {
        'image/png': { schema: z.string().openapi({ format: 'binary' }) },
        'image/jpeg': { schema: z.string().openapi({ format: 'binary' }) },
        'image/webp': { schema: z.string().openapi({ format: 'binary' }) },
      },
    },
  },
  responses: {
    200: { description: 'Saved (GEN-11)', ...json(WorkspaceSettingsSchema.extend(Notice.shape)) },
    400: { ...errorResponses[400], description: 'FD-21 on field "logo"' },
    403: errorResponses[403],
    413: { description: 'Body larger than 10 MB' },
  },
});

registry.registerPath({
  method: 'delete',
  path: '/w/{slug}/settings/logo',
  tags: ['Workspaces'],
  summary: 'Remove the workspace logo (P-08 step 3).',
  security,
  request: { params: slugParams },
  responses: {
    200: { description: 'Removed (GEN-11)', ...json(WorkspaceSettingsSchema.extend(Notice.shape)) },
    403: errorResponses[403],
  },
});
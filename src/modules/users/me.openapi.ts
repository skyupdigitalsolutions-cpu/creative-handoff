// File: src/modules/users/me.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { ROLES, WORKSPACE_STATES } from '../../shared/enums/index.js';
import {
  CompleteProfileBody,
  ConfirmDeletionBody,
  LastWorkspaceBody,
  RequestDeletionCodeBody,
  UpdateProfileBody,
} from '../../shared/schemas/auth.js';
import { MeSchema } from '../auth/auth.openapi.js';
import { bearerAuth } from '../workspaces/workspace-context.openapi.js';

const security = [{ [bearerAuth.name]: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });

const SessionSchema = registry.register(
  'SessionSummary',
  z.object({
    id: z.string(),
    userAgent: z.string().nullable(),
    ip: z.string().nullable(),
    createdAt: z.string().openapi({ format: 'date-time' }),
    lastUsedAt: z.string().openapi({ format: 'date-time' }),
    current: z.boolean(),
  }),
);

const MyWorkspaceSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  logoKey: z.string().nullable(),
  role: z.enum(ROLES),
  state: z.enum(WORKSPACE_STATES),
});

const WorkspaceChoiceSchema = registry.register(
  'WorkspaceChoice',
  z.object({
    workspaces: z.array(MyWorkspaceSchema),
    open: z.string().nullable().openapi({ description: 'Slug to open, or null to show the picker / AU-19.' }),
    notice: z
      .object({
        messageId: z.enum(['AU-19', 'AU-20']),
        message: z.string(),
        params: z.record(z.string(), z.string()).optional(),
      })
      .nullable(),
  }),
);

const MessageSchema = z.object({ messageId: z.string(), message: z.string() });

registry.registerPath({
  method: 'get',
  path: '/me',
  tags: ['Me'],
  summary: 'My profile',
  security,
  responses: { 200: { description: 'Profile', ...json(MeSchema) }, 401: errorResponses[401] },
});

registry.registerPath({
  method: 'post',
  path: '/me/complete-profile',
  tags: ['Me'],
  summary: 'Name and terms step for a new account (P-01 step 8)',
  security,
  request: { body: json(CompleteProfileBody) },
  responses: { 200: { description: 'Profile completed', ...json(MeSchema) }, 400: errorResponses[400] },
});

registry.registerPath({
  method: 'patch',
  path: '/me',
  tags: ['Me'],
  summary: 'Edit my name and mobile (P-05)',
  security,
  request: { body: json(UpdateProfileBody) },
  responses: {
    200: { description: 'Saved (GEN-11)', ...json(MeSchema.extend(MessageSchema.shape)) },
    400: errorResponses[400],
    409: { ...errorResponses[409], description: 'GEN-05 changed in another tab' },
  },
});

registry.registerPath({
  method: 'get',
  path: '/me/sessions',
  tags: ['Me'],
  summary: 'My signed-in sessions (P-03 step 7)',
  security,
  responses: { 200: { description: 'Sessions', ...json(z.object({ sessions: z.array(SessionSchema) })) } },
});

registry.registerPath({
  method: 'delete',
  path: '/me/sessions/{sessionId}',
  tags: ['Me'],
  summary: 'Sign out one of my sessions',
  security,
  request: { params: z.object({ sessionId: z.string() }) },
  responses: { 204: { description: 'Signed out' }, 404: errorResponses[404] },
});

registry.registerPath({
  method: 'post',
  path: '/me/sessions/sign-out-others',
  tags: ['Me'],
  summary: 'Sign out all my other sessions',
  security,
  responses: { 200: { description: 'Count signed out', ...json(z.object({ signedOut: z.number().int() })) } },
});

registry.registerPath({
  method: 'get',
  path: '/me/workspaces',
  tags: ['Me'],
  summary: 'My workspaces and which one to open (P-04)',
  security,
  responses: {
    200: { description: 'Workspaces', ...json(WorkspaceChoiceSchema) },
    403: { ...errorResponses[403], description: 'AU-09 profile not complete' },
  },
});

registry.registerPath({
  method: 'put',
  path: '/me/last-workspace',
  tags: ['Me'],
  summary: 'Remember the workspace I switched to (P-04 step 6)',
  security,
  request: { body: json(LastWorkspaceBody) },
  responses: { 204: { description: 'Saved' }, 404: errorResponses[404] },
});

registry.registerPath({
  method: 'post',
  path: '/me/deletion/code',
  tags: ['Me'],
  summary: 'Start deleting my account: emails a code (P-06)',
  security,
  request: { body: json(RequestDeletionCodeBody) },
  responses: {
    202: { description: 'Code sent (AU-01)' },
    400: { ...errorResponses[400], description: 'AU-17 DELETE not typed' },
    409: { ...errorResponses[409], description: 'AU-16 owns workspaces' },
    429: errorResponses[429],
  },
});

registry.registerPath({
  method: 'post',
  path: '/me/deletion/confirm',
  tags: ['Me'],
  summary: 'Delete my account with the emailed code (P-06)',
  security,
  request: { body: json(ConfirmDeletionBody) },
  responses: {
    200: { description: 'Deleted (AU-18)', ...json(MessageSchema) },
    409: { ...errorResponses[409], description: 'AU-16 owns workspaces' },
    422: { ...errorResponses[400], description: 'AU-02 / AU-03' },
  },
});

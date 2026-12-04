// File: src/modules/workspaces/workspace-context.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { PERMISSIONS } from '../../permissions/matrix.js';
import { LIMIT_KINDS, PLAN_CODES, ROLES, WORKSPACE_STATES } from '../../shared/enums/index.js';

export const bearerAuth = registry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
});

const permissionKeys = Object.keys(PERMISSIONS) as [string, ...string[]];

const WorkspaceContextSchema = registry.register(
  'WorkspaceContext',
  z.object({
    workspace: z.object({
      id: z.string().openapi({ example: 'ws_9Xk2pQ7v1LmN3bR8tY5wZa' }),
      slug: z.string().openapi({ example: 'skyup-creative-k7f2' }),
      name: z.string().openapi({ example: 'SkyUp Creative' }),
      state: z.enum(WORKSPACE_STATES),
      planCode: z.enum(PLAN_CODES),
      overLimit: z.array(z.enum(LIMIT_KINDS)),
    }),
    membership: z.object({ id: z.string(), role: z.enum(ROLES) }),
    permissions: z
      .partialRecord(z.enum(permissionKeys), z.enum(['all', 'own']))
      .openapi({ description: "Actions the caller's role may take; 'own' = only on records they own." }),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/w/{slug}',
  tags: ['Workspaces'],
  summary: 'Current workspace, your role, and your permissions',
  security: [{ [bearerAuth.name]: [] }],
  request: { params: z.object({ slug: z.string() }) },
  responses: {
    200: {
      description: 'Workspace context',
      content: { 'application/json': { schema: WorkspaceContextSchema } },
    },
    401: errorResponses[401],
    403: { ...errorResponses[403], description: 'Workspace suspended (GEN-12)' },
    404: errorResponses[404],
    429: errorResponses[429],
  },
});

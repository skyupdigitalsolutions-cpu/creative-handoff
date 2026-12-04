// File: src/routes/index.ts

import { Router } from 'express';

import { createAuthRouter } from '../modules/auth/index.js';
import { createHealthRouter, type HealthChecks } from '../modules/health/index.js';
import { createPublicInvitationsRouter } from '../modules/members/index.js';
import { createMeRouter } from '../modules/users/index.js';
import { createWorkspacesRouter } from '../modules/workspaces/index.js';

import { createTenantRouter } from './workspace.routes.js';

export interface ApiRouterOptions {
  healthChecks: HealthChecks;
}

/**
 * Everything under /api/v1:
 *   /health          health checks (no auth)
 *   /auth/…          sign in, refresh, sign out (signed out)
 *   /me/…            my profile, sessions, workspaces, invitations, account deletion (signed in)
 *   /workspaces      create a workspace (signed in)
 *   /invitations/…   preview and accept an invitation link
 *   /w/:slug/…       workspace routes (signed in + member of that workspace)
 * Coming next: /public/* (Week 2), /admin/* (Week 4), /webhooks/* (Week 4).
 */
export function createApiRouter(options: ApiRouterOptions): Router {
  const router = Router();
  router.use('/health', createHealthRouter(options.healthChecks));
  router.use('/auth', createAuthRouter());
  router.use('/me', createMeRouter());
  router.use('/workspaces', createWorkspacesRouter());
  router.use('/invitations', createPublicInvitationsRouter());
  router.use('/w/:slug', createTenantRouter());
  return router;
}

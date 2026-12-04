// File: src/modules/workspaces/workspaces.routes.ts

import { Router } from 'express';

import { authenticate, requireCompleteProfile } from '../../middleware/authenticate.js';
import { idempotency } from '../../middleware/idempotency.js';
import { apiRateLimit } from '../../middleware/rate-limit.js';

import { createWorkspaceHandler } from './workspace.controller.js';

/** /api/v1/workspaces — creating a workspace happens outside any workspace (P-07). */
export function createWorkspacesRouter(): Router {
  const router = Router();
  router.use(authenticate, requireCompleteProfile, apiRateLimit, idempotency);
  router.post('/', createWorkspaceHandler);
  return router;
}

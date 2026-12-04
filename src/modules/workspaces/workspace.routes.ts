// File: src/modules/workspaces/workspace.routes.ts

import { Router } from 'express';

import { permit } from '../../middleware/permit.js';

import { getWorkspaceContext } from './workspace-context.controller.js';
import { getSettingsHandler, updateSettingsHandler } from './workspace.controller.js';

/** Routes on the workspace itself: /api/v1/w/:slug and /api/v1/w/:slug/settings (P-08). */
export function createWorkspaceRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/', permit('workspace:view'), getWorkspaceContext);
  router.get('/settings', permit('workspace:update-settings'), getSettingsHandler);
  router.patch('/settings', permit('workspace:update-settings'), updateSettingsHandler);
  return router;
}

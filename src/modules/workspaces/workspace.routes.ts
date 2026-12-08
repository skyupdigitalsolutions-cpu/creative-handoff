// File: src/modules/workspaces/workspace.routes.ts

import express, { Router } from 'express';

import { permit } from '../../middleware/permit.js';

import { getWorkspaceContext } from './workspace-context.controller.js';
import {
  getSettingsHandler,
  removeLogoHandler,
  updateSettingsHandler,
  uploadLogoHandler,
} from './workspace.controller.js';

/** Raw image body for the logo; the CFG-16 limit (2 MB) is checked in the service. */
const logoBody = express.raw({ type: ['image/*', 'application/octet-stream'], limit: '10mb' });

/** Routes on the workspace itself: /api/v1/w/:slug and /api/v1/w/:slug/settings (P-08). */
export function createWorkspaceRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/', permit('workspace:view'), getWorkspaceContext);
  router.get('/settings', permit('workspace:update-settings'), getSettingsHandler);
  router.patch('/settings', permit('workspace:update-settings'), updateSettingsHandler);
  router.put('/settings/logo', permit('workspace:update-settings'), logoBody, uploadLogoHandler);
  router.delete('/settings/logo', permit('workspace:update-settings'), removeLogoHandler);
  return router;
}
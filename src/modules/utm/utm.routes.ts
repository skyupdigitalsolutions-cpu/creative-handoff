// File: src/modules/utm/utm.routes.ts

import { Router } from 'express';

import { permit } from '../../middleware/permit.js';

import {
  createTemplateHandler,
  deleteTemplateHandler,
  getRulesHandler,
  updateRulesHandler,
  updateTemplateHandler,
} from './utm.controller.js';

/** /api/v1/w/:slug/utm-rules — P-29. Owner and Admin only (AC-29.1: a Member gets GEN-03). */
export function createUtmRulesRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.use(permit('workspace:update-utm-rules'));
  router.get('/', getRulesHandler);
  router.put('/', updateRulesHandler);
  router.post('/templates', createTemplateHandler);
  router.patch('/templates/:templateId', updateTemplateHandler);
  router.delete('/templates/:templateId', deleteTemplateHandler);
  return router;
}
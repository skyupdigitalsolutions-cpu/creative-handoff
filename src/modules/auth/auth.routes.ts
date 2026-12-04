// File: src/modules/auth/auth.routes.ts

import { Router } from 'express';

import { requireAllowedOrigin } from '../../middleware/origin-check.js';
import { guestRateLimit } from '../../middleware/rate-limit.js';

import { refreshHandler, requestCodeHandler, signOutHandler, verifyCodeHandler } from './auth.controller.js';

/**
 * /api/v1/auth — signed-out routes. Limited per IP (CFG-72); OTP routes also have their own
 * per-email and per-IP limits (CFG-05, CFG-06). Cookie-based routes check Origin (BR-03.3).
 */
export function createAuthRouter(): Router {
  const router = Router();
  router.use(guestRateLimit);
  router.post('/code', requestCodeHandler);
  router.post('/verify', verifyCodeHandler);
  router.post('/refresh', requireAllowedOrigin, refreshHandler);
  router.post('/sign-out', requireAllowedOrigin, signOutHandler);
  return router;
}

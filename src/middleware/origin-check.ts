// File: src/middleware/origin-check.ts

import type { RequestHandler } from 'express';

import { allowedOrigins } from '../config/env.js';
import { AppError } from '../errors/app-error.js';

/**
 * CSRF protection for routes that act on the refresh cookie (BR-03.3): refresh and sign out.
 * Browsers always send Origin on cross-site POSTs, so a request from another site is refused.
 * Requests without Origin (curl, server-to-server, tests) can't carry a victim's cookie via a
 * browser, so they pass.
 */
export const requireAllowedOrigin: RequestHandler = (req, _res, next) => {
  const origin = req.get('origin');
  if (origin && !allowedOrigins.includes(origin.replace(/\/$/, ''))) {
    throw new AppError({ status: 403, code: 'ORIGIN_NOT_ALLOWED', messageId: 'GEN-03' });
  }
  next();
};

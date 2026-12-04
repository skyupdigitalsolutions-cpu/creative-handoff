// File: src/middleware/permit.ts

import type { RequestHandler } from 'express';

import { forbidden, notFound } from '../errors/http-errors.js';
import { scopeFor, type PermissionAction } from '../permissions/matrix.js';

/**
 * Checks the caller's role against the permission matrix (BPD §3.2) for one action.
 * Runs after `resolveTenant`. No permission → 403 GEN-03.
 *
 * Sets `req.permissionScope` to 'all' or 'own'. With 'own', the service must also check
 * that the caller owns the record (for example a Member editing their own project).
 *
 *   router.post('/projects/:id/archive', permit('projects:archive'), validated(…))
 */
export function permit(action: PermissionAction): RequestHandler {
  return (req, _res, next) => {
    if (!req.membership) throw notFound('WORKSPACE_NOT_FOUND');
    const scope = scopeFor(req.membership.role, action);
    if (!scope) throw forbidden();
    req.permissionScope = scope;
    next();
  };
}

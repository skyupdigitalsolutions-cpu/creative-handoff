// File: src/middleware/workspace-state.ts

import type { RequestHandler } from 'express';

import { AppError } from '../errors/app-error.js';
import { notFound } from '../errors/http-errors.js';

export interface WorkspaceStateOptions {
  /** Owner's billing pages stay usable while suspended (BPD §4.2). */
  allowWhenSuspended?: boolean;
  /** Owner's Restore action stays usable during the deletion grace period (P-15). */
  allowWhenPendingDeletion?: boolean;
}

/**
 * Workspace state checks (G-17, BPD §4.2). Runs after `resolveTenant`.
 * - Suspended: everything returns 403 GEN-12, except routes that opt in for the Owner.
 * - Pending deletion: members are signed out of the workspace with 404 GEN-07; only the Owner
 *   can reach routes that opt in (Restore).
 * The Over limit flag is checked separately, only on actions that add usage (requireWithinPlan).
 */
export function enforceWorkspaceState(options: WorkspaceStateOptions = {}): RequestHandler {
  return (req, _res, next) => {
    const workspace = req.workspace;
    if (!workspace || !req.membership) throw notFound('WORKSPACE_NOT_FOUND');
    const isOwner = req.membership.role === 'owner';

    if (workspace.state === 'suspended' && !(options.allowWhenSuspended && isOwner)) {
      throw new AppError({ status: 403, code: 'WORKSPACE_SUSPENDED', messageId: 'GEN-12' });
    }
    if (workspace.state === 'pending_deletion' && !(options.allowWhenPendingDeletion && isOwner)) {
      throw notFound('WORKSPACE_PENDING_DELETION');
    }
    next();
  };
}

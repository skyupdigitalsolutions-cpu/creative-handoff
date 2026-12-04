// File: src/modules/workspaces/workspace-context.controller.ts

import type { RequestHandler } from 'express';

import { notFound } from '../../errors/http-errors.js';
import {
  PERMISSIONS,
  scopeFor,
  type PermissionAction,
  type PermissionScope,
} from '../../permissions/matrix.js';

/**
 * GET /api/v1/w/:slug
 * The current workspace and what the caller may do in it. The frontend loads this when a
 * workspace opens, to show the right navigation and hide buttons the role can't use.
 */
export const getWorkspaceContext: RequestHandler = (req, res) => {
  const workspace = req.workspace;
  const membership = req.membership;
  if (!workspace || !membership) throw notFound('WORKSPACE_NOT_FOUND');

  const permissions: Partial<Record<PermissionAction, PermissionScope>> = {};
  for (const action of Object.keys(PERMISSIONS) as PermissionAction[]) {
    const scope = scopeFor(membership.role, action);
    if (scope) permissions[action] = scope;
  }

  res.json({
    workspace: {
      id: workspace.id,
      slug: workspace.slug,
      name: workspace.name,
      state: workspace.state,
      planCode: workspace.planCode,
      overLimit: workspace.overLimit,
    },
    membership: { id: membership.id, role: membership.role },
    permissions,
  });
};

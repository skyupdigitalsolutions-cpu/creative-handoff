// File: src/middleware/resolve-tenant.ts

import type { RequestHandler } from 'express';

import { notFound, unauthorized } from '../errors/http-errors.js';
import { Membership } from '../modules/members/membership.model.js';
import { Workspace } from '../modules/workspaces/workspace.model.js';

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,79}$/;

/**
 * Resolves /w/:slug/… to a workspace and the caller's Active membership (G-16).
 *
 * The workspace comes from the URL slug, but access is decided only by the membership found
 * in the database for the signed-in user. Unknown slug, no membership, or an ended membership
 * all return the same 404 GEN-07, so nobody can learn which workspaces exist (G-13).
 *
 * Must run after `authenticate`. Sets `req.workspace` and `req.membership`.
 */
export const resolveTenant: RequestHandler = async (req, _res, next) => {
  if (!req.auth) throw unauthorized();

  const slug = req.params.slug;
  if (typeof slug !== 'string' || !SLUG_PATTERN.test(slug)) throw notFound('WORKSPACE_NOT_FOUND');

  const workspace = await Workspace.findOne({ slug }).lean();
  if (!workspace) throw notFound('WORKSPACE_NOT_FOUND');

  const membership = await Membership.findOne({
    workspaceId: workspace._id,
    userId: req.auth.userId,
    state: 'active',
  }).lean();
  if (!membership) throw notFound('WORKSPACE_NOT_FOUND');

  req.workspace = {
    id: workspace._id,
    slug: workspace.slug,
    name: workspace.name,
    state: workspace.state,
    planCode: workspace.planCode,
    overLimit: workspace.overLimit,
    ownerUserId: workspace.ownerUserId,
    settings: (workspace.settings ?? {}) as Record<string, unknown>,
  };
  req.membership = { id: membership._id, role: membership.role };
  next();
};

// File: src/middleware/require-within-plan.ts

import type { RequestHandler } from 'express';

import { cfg } from '../config/cfg.service.js';
import { AppError } from '../errors/app-error.js';
import { notFound } from '../errors/http-errors.js';
import type { LimitKind } from '../shared/enums/index.js';

/** Words used in BL-09: "over its {limit} limit … free up {what}". */
const LIMIT_WORDS: Record<LimitKind, { limit: string; what: string }> = {
  storage: { limit: 'storage', what: 'storage space' },
  members: { limit: 'member', what: 'member seats' },
  review_links: { limit: 'active review link', what: 'review links' },
};

/**
 * Blocks actions that add usage while the workspace is over a plan limit (G-17):
 * uploads, new versions, invitations, new review links. Everything else keeps working.
 * Returns 422 BL-09. Put it on those routes only, after `resolveTenant`.
 *
 *   router.post('/uploads', permit('assets:upload'), requireWithinPlan(), …)
 */
export function requireWithinPlan(): RequestHandler {
  return (req, _res, next) => {
    const workspace = req.workspace;
    if (!workspace) throw notFound('WORKSPACE_NOT_FOUND');

    const exceeded = workspace.overLimit[0];
    if (exceeded) {
      const plan = cfg.get('CFG-60')[workspace.planCode];
      throw new AppError({
        status: 422,
        code: 'OVER_PLAN_LIMIT',
        messageId: 'BL-09',
        params: { ...LIMIT_WORDS[exceeded], plan: plan.label },
      });
    }
    next();
  };
}

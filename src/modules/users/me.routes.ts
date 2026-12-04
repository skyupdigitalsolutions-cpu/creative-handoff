// File: src/modules/users/me.routes.ts

import { Router } from 'express';

import { authenticate, requireCompleteProfile } from '../../middleware/authenticate.js';
import { idempotency } from '../../middleware/idempotency.js';
import { apiRateLimit } from '../../middleware/rate-limit.js';
import { acceptMyInvitationHandler, myInvitationsHandler } from '../members/members.controller.js';

import {
  completeProfileHandler,
  confirmDeletionHandler,
  deletionCodeHandler,
  getMeHandler,
  lastWorkspaceHandler,
  listSessionsHandler,
  myWorkspacesHandler,
  revokeSessionHandler,
  signOutOthersHandler,
  updateProfileHandler,
} from './me.controller.js';

/**
 * /api/v1/me — the signed-in user's own account (P-01 step 8, P-03, P-04, P-05, P-06).
 * Profile, sessions and account deletion work before the name/terms step is done, so a new
 * user can finish it or leave; workspace routes need a complete profile.
 */
export function createMeRouter(): Router {
  const router = Router();
  router.use(authenticate, apiRateLimit, idempotency);

  router.get('/', getMeHandler);
  router.post('/complete-profile', completeProfileHandler);
  router.patch('/', updateProfileHandler);

  router.get('/sessions', listSessionsHandler);
  router.delete('/sessions/:sessionId', revokeSessionHandler);
  router.post('/sessions/sign-out-others', signOutOthersHandler);

  router.get('/workspaces', requireCompleteProfile, myWorkspacesHandler);
  router.put('/last-workspace', requireCompleteProfile, lastWorkspaceHandler);

  // Pending invitations for my email (AU-15) and accepting one (P-10).
  router.get('/invitations', requireCompleteProfile, myInvitationsHandler);
  router.post('/invitations/:invitationId/accept', requireCompleteProfile, acceptMyInvitationHandler);

  router.post('/deletion/code', deletionCodeHandler);
  router.post('/deletion/confirm', confirmDeletionHandler);
  return router;
}

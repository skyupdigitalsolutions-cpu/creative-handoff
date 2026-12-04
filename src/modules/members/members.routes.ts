// File: src/modules/members/members.routes.ts

import { Router } from 'express';

import { authenticate, requireCompleteProfile } from '../../middleware/authenticate.js';
import { idempotency } from '../../middleware/idempotency.js';
import { permit } from '../../middleware/permit.js';
import { apiRateLimit, guestRateLimit } from '../../middleware/rate-limit.js';
import { requireWithinPlan } from '../../middleware/require-within-plan.js';

import {
  acceptByTokenHandler,
  changeRoleHandler,
  copyLinkHandler,
  inviteHandler,
  leaveHandler,
  listInvitationsHandler,
  listMembersHandler,
  ownershipCodeHandler,
  ownershipTransferHandler,
  previewInvitationHandler,
  removeMemberHandler,
  resendHandler,
  revokeHandler,
} from './members.controller.js';

/** /api/v1/w/:slug/members — P-12. */
export function createMembersRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/', permit('members:view'), listMembersHandler);
  router.patch('/:membershipId/role', permit('members:change-role'), changeRoleHandler);
  // Admins may remove Members; removing an Admin is checked in the service (Owner only).
  router.delete('/:membershipId', permit('members:remove-member'), removeMemberHandler);
  return router;
}

/** /api/v1/w/:slug/invitations — P-09 and P-11. */
export function createInvitationsRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/', permit('invitations:manage'), listInvitationsHandler);
  router.post('/', permit('members:invite-member'), requireWithinPlan(), inviteHandler);
  router.post('/:invitationId/resend', permit('invitations:manage'), resendHandler);
  router.post('/:invitationId/copy-link', permit('invitations:manage'), copyLinkHandler);
  router.post('/:invitationId/revoke', permit('invitations:manage'), revokeHandler);
  return router;
}

/** /api/v1/w/:slug/leave and /ownership/* — P-13 and P-14. */
export function createMembershipActionRoutes(): Router {
  const router = Router({ mergeParams: true });
  // Everyone may call leave; the Owner gets MB-19 from the service.
  router.post('/leave', permit('members:view'), leaveHandler);
  router.post('/ownership/code', permit('workspace:transfer-ownership'), ownershipCodeHandler);
  router.post('/ownership/transfer', permit('workspace:transfer-ownership'), ownershipTransferHandler);
  return router;
}

/** /api/v1/invitations — opening an Accept link (P-10). Preview works signed out. */
export function createPublicInvitationsRouter(): Router {
  const router = Router();
  router.get('/preview', guestRateLimit, previewInvitationHandler);
  router.post(
    '/accept',
    authenticate,
    requireCompleteProfile,
    apiRateLimit,
    idempotency,
    acceptByTokenHandler,
  );
  return router;
}

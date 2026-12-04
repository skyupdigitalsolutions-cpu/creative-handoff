// File: src/modules/members/members.controller.ts

import type { Request, RequestHandler } from 'express';
import { z } from 'zod';

import { notFound, unauthorized } from '../../errors/http-errors.js';
import { clientIp } from '../../middleware/rate-limit.js';
import { validated } from '../../middleware/validate.js';
import { formatMessage } from '../../shared/messages/index.js';
import {
  AcceptInvitationBody,
  ChangeRoleBody,
  InvitationIdParams,
  InviteMemberBody,
  MembershipIdParams,
  MyInvitationParams,
  OwnershipCodeBody,
  OwnershipTransferBody,
} from '../../shared/schemas/workspaces.js';
import { actorFromRequest } from '../audit/audit.service.js';

import {
  acceptInvitationById,
  acceptInvitationByToken,
  inviteMember,
  listInvitations,
  listMyInvitations,
  previewInvitation,
  reissueInvitation,
  revokeInvitation,
  type AcceptResult,
} from './invitation.service.js';
import {
  changeRole,
  leaveWorkspace,
  listMembers,
  removeMember,
  requestTransferCode,
  transferOwnership,
  type WorkspaceRef,
} from './member.service.js';

function tenant(req: Request): {
  ws: WorkspaceRef;
  userId: string;
  role: 'owner' | 'admin' | 'member';
  membershipId: string;
} {
  if (!req.workspace || !req.membership || !req.auth) throw notFound('WORKSPACE_NOT_FOUND');
  return {
    ws: { id: req.workspace.id, name: req.workspace.name, ownerUserId: req.workspace.ownerUserId },
    userId: req.auth.userId,
    role: req.membership.role,
    membershipId: req.membership.id,
  };
}

const withMessage = (
  messageId: Parameters<typeof formatMessage>[0],
  params: Record<string, string | number> = {},
) => ({
  messageId,
  message: formatMessage(messageId, params),
  params,
});

// ---------- Members (P-12, P-13) ----------

export const listMembersHandler: RequestHandler = async (req, res) => {
  res.json({ members: await listMembers(tenant(req).ws.id) });
};

export const changeRoleHandler = validated(
  { params: MembershipIdParams, body: ChangeRoleBody },
  async ({ params, body }, req, res) => {
    const result = await changeRole({
      workspace: tenant(req).ws,
      membershipId: params.membershipId,
      role: body.role,
      actor: actorFromRequest(req),
    });
    res.json(withMessage('MB-16', result));
  },
);

export const removeMemberHandler = validated({ params: MembershipIdParams }, async ({ params }, req, res) => {
  const t = tenant(req);
  const result = await removeMember({
    workspace: t.ws,
    membershipId: params.membershipId,
    actorRole: t.role,
    actor: actorFromRequest(req),
  });
  res.json(withMessage('MB-15', result));
});

export const leaveHandler: RequestHandler = async (req, res) => {
  const t = tenant(req);
  await leaveWorkspace({
    workspace: t.ws,
    membershipId: t.membershipId,
    role: t.role,
    actor: actorFromRequest(req),
  });
  res.status(204).end();
};

// ---------- Ownership (P-14) ----------

export const ownershipCodeHandler = validated({ body: OwnershipCodeBody }, async ({ body }, req, res) => {
  const t = tenant(req);
  if (!req.user) throw unauthorized();
  const sent = await requestTransferCode({
    workspace: t.ws,
    newOwnerMembershipId: body.newOwnerMembershipId,
    confirmName: body.confirmName,
    ownerEmail: req.user.email,
    ip: clientIp(req),
  });
  res.status(202).json({
    ...sent,
    ...withMessage('AU-01', { n: sent.digits, email: sent.email, minutes: sent.expiresInMinutes }),
  });
});

export const ownershipTransferHandler = validated(
  { body: OwnershipTransferBody },
  async ({ body }, req, res) => {
    const t = tenant(req);
    if (!req.user) throw unauthorized();
    const result = await transferOwnership({
      workspace: t.ws,
      newOwnerMembershipId: body.newOwnerMembershipId,
      confirmName: body.confirmName,
      code: body.code,
      ownerUserId: t.userId,
      ownerMembershipId: t.membershipId,
      ownerEmail: req.user.email,
      actor: actorFromRequest(req),
    });
    res.json(withMessage('WS-10', result));
  },
);

// ---------- Invitations (P-09, P-11) ----------

export const listInvitationsHandler: RequestHandler = async (req, res) => {
  res.json({ invitations: await listInvitations(tenant(req).ws.id) });
};

export const inviteHandler = validated({ body: InviteMemberBody }, async ({ body }, req, res) => {
  const t = tenant(req);
  const invitation = await inviteMember({
    workspaceId: t.ws.id,
    inviter: { userId: t.userId, role: t.role },
    email: body.email,
    role: body.role,
    message: body.message,
    actor: actorFromRequest(req),
  });
  res.status(201).json({ invitation, ...withMessage('MB-05', { email: invitation.email }) });
});

const reissue = (sendEmail: boolean) =>
  validated({ params: InvitationIdParams }, async ({ params }, req, res) => {
    const t = tenant(req);
    const result = await reissueInvitation({
      workspaceId: t.ws.id,
      invitationId: params.invitationId,
      manager: { userId: t.userId, role: t.role },
      sendEmail,
      actor: actorFromRequest(req),
    });
    res.json(
      sendEmail
        ? { invitation: result.invitation, ...withMessage('MB-05', { email: result.invitation.email }) }
        : { invitation: result.invitation, link: result.link, ...withMessage('MB-21') },
    );
  });

export const resendHandler = reissue(true);
export const copyLinkHandler = reissue(false);

export const revokeHandler = validated({ params: InvitationIdParams }, async ({ params }, req, res) => {
  const t = tenant(req);
  const result = await revokeInvitation({
    workspaceId: t.ws.id,
    invitationId: params.invitationId,
    manager: { userId: t.userId, role: t.role },
    actor: actorFromRequest(req),
  });
  res.json(withMessage('MB-13', result));
});

// ---------- Accepting (P-10) and my invitations (AU-15) ----------

const signedIn = (req: Request) => {
  if (!req.auth || !req.user) throw unauthorized();
  return { id: req.auth.userId, email: req.user.email };
};

const acceptResponse = (result: AcceptResult) => ({
  workspace: result.workspace,
  role: result.role,
  ...withMessage(result.messageId, result.params),
});

export const previewInvitationHandler = validated(
  { query: z.object({ token: z.string().min(10).max(200) }) },
  async ({ query }, _req, res) => {
    res.json(await previewInvitation(query.token));
  },
);

export const acceptByTokenHandler = validated({ body: AcceptInvitationBody }, async ({ body }, req, res) => {
  res.json(acceptResponse(await acceptInvitationByToken(body.token, signedIn(req), actorFromRequest(req))));
});

export const myInvitationsHandler: RequestHandler = async (req, res) => {
  const invitations = await listMyInvitations(signedIn(req).email);
  res.json({
    invitations,
    notice: invitations.length > 0 ? withMessage('AU-15', { n: invitations.length }) : null,
  });
};

export const acceptMyInvitationHandler = validated(
  { params: MyInvitationParams },
  async ({ params }, req, res) => {
    res.json(
      acceptResponse(await acceptInvitationById(params.invitationId, signedIn(req), actorFromRequest(req))),
    );
  },
);

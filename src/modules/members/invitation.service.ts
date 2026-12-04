// File: src/modules/members/invitation.service.ts

import type { ClientSession } from 'mongoose';

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { forbidden, notFound } from '../../errors/http-errors.js';
import { hashesEqual, hashSecret } from '../../lib/crypto.js';
import { scopeFor } from '../../permissions/matrix.js';
import type { Role } from '../../shared/enums/index.js';
import { newToken } from '../../utils/id.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { enqueueOutbox } from '../outbox/outbox.service.js';
import { displayName, findUserBrief, findUserByEmail, findUsersByIds } from '../users/user.service.js';
import { findWorkspaceBrief } from '../workspaces/workspace.service.js';

import { acceptUrl, invitationEmail, roleLabel } from './invitation.email.js';
import { Invitation, type InvitationDoc } from './invitation.model.js';
import {
  addMembership,
  countActiveMembers,
  findActiveMembershipByUser,
  isActiveMember,
} from './membership.service.js';

/**
 * Invitations (P-09 to P-11) and accepting them (P-10).
 * Tokens: "<invitationId>.<secret>"; only HMAC(secret) is stored. Lookups by token cross
 * workspaces by design (the invitee isn't a member yet), so they opt out of the tenant check.
 */

const HOUR = 3600;

interface Inviter {
  userId: string;
  role: Role;
}

export interface InvitationView {
  id: string;
  email: string;
  role: 'member' | 'admin';
  status: 'pending' | 'expired';
  invitedBy: { id: string; name: string };
  lastSentAt: Date | null;
  expiresAt: Date;
}

const isExpired = (inv: { expiresAt: Date }, now = new Date()) => inv.expiresAt <= now;

function issueToken(invitationId: string): { token: string; hash: string } {
  const secret = newToken(24);
  return { token: `${invitationId}.${secret}`, hash: hashSecret('invitation-token', secret) };
}

function parseToken(token: string): { invitationId: string; secret: string } | null {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  return { invitationId: token.slice(0, dot), secret: token.slice(dot + 1) };
}

/** Seats in use = Active members + Pending (not expired) invitations (BR-09.1, MB-03). */
export async function seatsInUse(workspaceId: string, session?: ClientSession): Promise<number> {
  const [members, pending] = await Promise.all([
    countActiveMembers(workspaceId, session),
    Invitation.countDocuments({ workspaceId, state: 'pending', expiresAt: { $gt: new Date() } }).session(
      session ?? null,
    ),
  ]);
  return members + pending;
}

async function queueInvitationEmail(
  invitation: { email: string; role: string; expiresAt: Date; message?: string | null; workspaceId: string },
  token: string,
  inviterUserId: string,
  session: ClientSession,
): Promise<void> {
  const [workspace, inviter] = await Promise.all([
    findWorkspaceBrief(invitation.workspaceId),
    findUserBrief(inviterUserId),
  ]);
  await enqueueOutbox(
    'email.send',
    invitationEmail({
      to: invitation.email,
      workspaceName: workspace?.name ?? 'a workspace',
      inviterName: displayName(inviter),
      role: invitation.role,
      expiresAt: invitation.expiresAt,
      message: invitation.message ?? null,
      token,
    }),
    { session, workspaceId: invitation.workspaceId },
  );
}

// ---------------------------------------------------------------------------------------------
// P-09 Invite a member
// ---------------------------------------------------------------------------------------------

export async function inviteMember(input: {
  workspaceId: string;
  inviter: Inviter;
  email: string;
  role: 'member' | 'admin';
  message?: string | undefined;
  actor: AuditActor;
}): Promise<InvitationView> {
  // Only the Owner may invite an Admin (an Admin editing the request gets GEN-03).
  if (input.role === 'admin' && scopeFor(input.inviter.role, 'members:invite-admin') === null)
    throw forbidden();

  const workspace = await findWorkspaceBrief(input.workspaceId);
  if (!workspace) throw notFound('WORKSPACE_NOT_FOUND');

  const existingUser = await findUserByEmail(input.email);
  if (existingUser && (await isActiveMember(input.workspaceId, existingUser._id))) {
    throw new AppError({
      status: 409,
      code: 'ALREADY_MEMBER',
      messageId: 'MB-01',
      field: 'email',
      params: { email: input.email },
    });
  }

  const now = new Date();
  const pendingForEmail = await Invitation.findOne({
    workspaceId: input.workspaceId,
    email: input.email,
    state: 'pending',
  });
  if (pendingForEmail && !isExpired(pendingForEmail, now)) {
    throw new AppError({
      status: 409,
      code: 'ALREADY_INVITED',
      messageId: 'MB-02',
      field: 'email',
      params: { email: input.email },
    });
  }

  const plan = cfg.get('CFG-60')[workspace.planCode];
  if ((await seatsInUse(input.workspaceId)) >= plan.maxMembers) {
    throw new AppError({
      status: 422,
      code: 'MEMBER_LIMIT_REACHED',
      messageId: 'MB-03',
      params: { plan: plan.label, max: plan.maxMembers },
    });
  }
  const maxPending = cfg.get('CFG-15');
  const pendingCount = await Invitation.countDocuments({
    workspaceId: input.workspaceId,
    state: 'pending',
    expiresAt: { $gt: now },
  });
  if (pendingCount >= maxPending) {
    throw new AppError({
      status: 422,
      code: 'TOO_MANY_PENDING',
      messageId: 'MB-04',
      params: { max: maxPending },
    });
  }

  return withTransaction(async (session) => {
    // An expired invitation for the same email is replaced by the new one.
    if (pendingForEmail) {
      await Invitation.updateOne(
        { workspaceId: input.workspaceId, _id: pendingForEmail._id, state: 'pending' },
        { $set: { state: 'revoked', revokedAt: now, revokedBy: input.inviter.userId } },
        { session },
      );
    }
    const draft = new Invitation({
      workspaceId: input.workspaceId,
      email: input.email,
      role: input.role,
      message: input.message?.trim() ? input.message.trim() : null,
      tokenHash: 'pending',
      expiresAt: new Date(now.getTime() + cfg.get('CFG-13') * 1000),
      invitedBy: input.inviter.userId,
      sendLog: [now],
    });
    const { token, hash } = issueToken(draft._id);
    draft.tokenHash = hash;
    await draft.save({ session });

    await queueInvitationEmail(draft, token, input.inviter.userId, session);
    await recordAudit(
      input.actor,
      {
        action: 'INVITATION_SENT',
        workspaceId: input.workspaceId,
        entityType: 'invitation',
        entityId: draft._id,
        metadata: { role: input.role },
      },
      session,
    );
    const inviter = await findUserBrief(input.inviter.userId);
    return {
      id: draft._id,
      email: draft.email,
      role: draft.role,
      status: 'pending' as const,
      invitedBy: { id: input.inviter.userId, name: displayName(inviter) },
      lastSentAt: now,
      expiresAt: draft.expiresAt,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// P-11 List, resend, copy link, revoke
// ---------------------------------------------------------------------------------------------

export async function listInvitations(workspaceId: string): Promise<InvitationView[]> {
  const rows = await Invitation.find({ workspaceId, state: 'pending' }).sort({ createdAt: -1 }).lean();
  const inviters = await findUsersByIds(rows.map((r) => r.invitedBy));
  const now = new Date();
  return rows.map((r) => ({
    id: r._id,
    email: r.email,
    role: r.role,
    status: isExpired(r, now) ? 'expired' : 'pending',
    invitedBy: { id: r.invitedBy, name: displayName(inviters.get(r.invitedBy)) },
    lastSentAt: r.sendLog.at(-1) ?? null,
    expiresAt: r.expiresAt,
  }));
}

async function loadManageable(workspaceId: string, invitationId: string, manager: Inviter) {
  const invitation = await Invitation.findOne({ workspaceId, _id: invitationId }).lean();
  if (!invitation) throw notFound('INVITATION_NOT_FOUND');
  // Admins manage Member-role invitations only (P-11 "Who").
  const scope = scopeFor(manager.role, 'invitations:manage');
  if (!scope || (scope === 'own' && invitation.role !== 'member')) throw forbidden();
  if (invitation.state !== 'pending') {
    throw new AppError({ status: 409, code: 'INVITATION_NOT_PENDING', messageId: 'MB-08' });
  }
  return invitation;
}

/** Resend (email) or Copy link (no email). Both issue a new token and count toward CFG-14. */
export async function reissueInvitation(input: {
  workspaceId: string;
  invitationId: string;
  manager: Inviter;
  sendEmail: boolean;
  actor: AuditActor;
}): Promise<{ invitation: InvitationView; link: string }> {
  const invitation = await loadManageable(input.workspaceId, input.invitationId, input.manager);

  const limit = cfg.get('CFG-14');
  const windowStart = Date.now() - limit.windowSec * 1000;
  // The first send doesn't count; only Resend and Copy link do.
  const recentReissues = invitation.sendLog.slice(1).filter((d) => d.getTime() > windowStart).length;
  if (recentReissues >= limit.max) {
    throw new AppError({
      status: 429,
      code: 'INVITATION_RESEND_LIMIT',
      messageId: 'MB-12',
      params: { max: limit.max },
    });
  }

  const now = new Date();
  const { token, hash } = issueToken(invitation._id);
  const expiresAt = new Date(now.getTime() + cfg.get('CFG-13') * 1000);

  return withTransaction(async (session) => {
    const updated = await Invitation.findOneAndUpdate(
      { workspaceId: input.workspaceId, _id: invitation._id, state: 'pending' },
      { $set: { tokenHash: hash, expiresAt }, $push: { sendLog: now } },
      { returnDocument: 'after', session },
    ).lean();
    if (!updated) throw new AppError({ status: 409, code: 'INVITATION_NOT_PENDING', messageId: 'MB-08' });

    if (input.sendEmail) await queueInvitationEmail(updated, token, input.manager.userId, session);
    await recordAudit(
      input.actor,
      {
        action: 'INVITATION_RESENT',
        workspaceId: input.workspaceId,
        entityType: 'invitation',
        entityId: invitation._id,
        metadata: { via: input.sendEmail ? 'email' : 'copy_link' },
      },
      session,
    );
    const inviter = await findUserBrief(updated.invitedBy);
    return {
      invitation: {
        id: updated._id,
        email: updated.email,
        role: updated.role,
        status: 'pending' as const,
        invitedBy: { id: updated.invitedBy, name: displayName(inviter) },
        lastSentAt: now,
        expiresAt: updated.expiresAt,
      },
      link: acceptUrl(token),
    };
  });
}

export async function revokeInvitation(input: {
  workspaceId: string;
  invitationId: string;
  manager: Inviter;
  actor: AuditActor;
}): Promise<{ email: string }> {
  const invitation = await loadManageable(input.workspaceId, input.invitationId, input.manager);
  return withTransaction(async (session) => {
    const result = await Invitation.updateOne(
      { workspaceId: input.workspaceId, _id: invitation._id, state: 'pending' },
      { $set: { state: 'revoked', revokedAt: new Date(), revokedBy: input.manager.userId } },
      { session },
    );
    if (result.modifiedCount !== 1) {
      throw new AppError({ status: 409, code: 'INVITATION_NOT_PENDING', messageId: 'MB-08' });
    }
    await recordAudit(
      input.actor,
      {
        action: 'INVITATION_REVOKED',
        workspaceId: input.workspaceId,
        entityType: 'invitation',
        entityId: invitation._id,
      },
      session,
    );
    return { email: invitation.email };
  });
}

// ---------------------------------------------------------------------------------------------
// P-10 Accept an invitation (and the AU-15 list after sign-in)
// ---------------------------------------------------------------------------------------------

const noLongerValid = () => new AppError({ status: 404, code: 'INVITATION_INVALID', messageId: 'MB-08' });

async function findByToken(token: string): Promise<InvitationDoc | null> {
  const parsed = parseToken(token);
  if (!parsed) return null;
  const invitation = await Invitation.findOne({ _id: parsed.invitationId })
    .setOptions({ skipTenantCheck: true })
    .lean();
  if (!invitation) return null;
  return hashesEqual(hashSecret('invitation-token', parsed.secret), invitation.tokenHash) ? invitation : null;
}

export interface InvitationPreview {
  workspaceName: string;
  role: 'member' | 'admin';
  inviterName: string;
  email: string;
  status: 'pending' | 'expired';
}

/** For the Accept page before sign-in: shows the workspace and pre-fills the invited email. */
export async function previewInvitation(token: string): Promise<InvitationPreview> {
  const invitation = await findByToken(token);
  if (!invitation || invitation.state !== 'pending') throw noLongerValid();
  const workspace = await findWorkspaceBrief(invitation.workspaceId);
  if (!workspace || workspace.state !== 'active') throw noLongerValid();
  const inviter = await findUserBrief(invitation.invitedBy);
  return {
    workspaceName: workspace.name,
    role: invitation.role,
    inviterName: displayName(inviter),
    email: invitation.email,
    status: isExpired(invitation) ? 'expired' : 'pending',
  };
}

export interface AcceptResult {
  messageId: 'MB-10' | 'MB-11';
  params: Record<string, string>;
  workspace: { id: string; slug: string; name: string };
  role: Role;
}

async function accept(
  invitation: InvitationDoc,
  user: { id: string; email: string },
  actor: AuditActor,
): Promise<AcceptResult> {
  const workspace = await findWorkspaceBrief(invitation.workspaceId);
  if (!workspace || workspace.state !== 'active') throw noLongerValid();
  const ws = { id: workspace.id, slug: workspace.slug, name: workspace.name };

  const existing = await findActiveMembershipByUser(workspace.id, user.id);
  if (existing) {
    return { messageId: 'MB-11', params: { workspace: workspace.name }, workspace: ws, role: existing.role };
  }
  if (invitation.state !== 'pending') throw noLongerValid();

  const inviter = await findUserBrief(invitation.invitedBy);
  if (isExpired(invitation)) {
    throw new AppError({
      status: 410,
      code: 'INVITATION_EXPIRED',
      messageId: 'MB-07',
      params: { inviter: displayName(inviter) },
    });
  }
  if (invitation.email !== user.email) {
    throw new AppError({
      status: 403,
      code: 'INVITATION_EMAIL_MISMATCH',
      messageId: 'MB-09',
      params: { inviteEmail: invitation.email, currentEmail: user.email },
    });
  }

  const plan = cfg.get('CFG-60')[workspace.planCode];
  return withTransaction(async (session) => {
    // The invitation's own seat was reserved; refuse only if members alone already fill the plan.
    if ((await countActiveMembers(workspace.id, session)) >= plan.maxMembers) {
      throw new AppError({
        status: 409,
        code: 'MEMBER_LIMIT_REACHED',
        messageId: 'MB-20',
        params: { workspace: workspace.name, inviter: displayName(inviter) },
      });
    }
    const consumed = await Invitation.updateOne(
      { workspaceId: workspace.id, _id: invitation._id, state: 'pending' },
      { $set: { state: 'accepted', acceptedBy: user.id, acceptedAt: new Date() } },
      { session },
    );
    if (consumed.modifiedCount !== 1) throw noLongerValid();
    await addMembership(workspace.id, user.id, invitation.role, session);
    await recordAudit(
      actor,
      {
        action: 'INVITATION_ACCEPTED',
        workspaceId: workspace.id,
        entityType: 'invitation',
        entityId: invitation._id,
        metadata: { role: invitation.role },
      },
      session,
    );
    return {
      messageId: 'MB-10' as const,
      params: { workspace: workspace.name, role: roleLabel(invitation.role) },
      workspace: ws,
      role: invitation.role,
    };
  });
}

export async function acceptInvitationByToken(
  token: string,
  user: { id: string; email: string },
  actor: AuditActor,
): Promise<AcceptResult> {
  const invitation = await findByToken(token);
  if (!invitation) throw noLongerValid();
  return acceptWithRetry(invitation, user, actor);
}

/** Accept from the AU-15 list after sign-in: the invitation must be for the caller's email. */
export async function acceptInvitationById(
  invitationId: string,
  user: { id: string; email: string },
  actor: AuditActor,
): Promise<AcceptResult> {
  const invitation = await Invitation.findOne({ _id: invitationId, email: user.email })
    .setOptions({ skipTenantCheck: true })
    .lean();
  if (!invitation) throw noLongerValid();
  return acceptWithRetry(invitation, user, actor);
}

/** A double click can race to the unique index (BR-10.1); the loser just reports MB-11. */
async function acceptWithRetry(
  invitation: InvitationDoc,
  user: { id: string; email: string },
  actor: AuditActor,
): Promise<AcceptResult> {
  try {
    return await accept(invitation, user, actor);
  } catch (error) {
    if ((error as { code?: number }).code === 11000) return accept(invitation, user, actor);
    throw error;
  }
}

export interface MyInvitation {
  id: string;
  workspaceName: string;
  role: 'member' | 'admin';
  inviterName: string;
  expiresAt: Date;
}

/** Pending, unexpired invitations for the signed-in email (AU-15 after sign-in). */
export async function listMyInvitations(email: string): Promise<MyInvitation[]> {
  const rows = await Invitation.find({ email, state: 'pending', expiresAt: { $gt: new Date() } })
    .setOptions({ skipTenantCheck: true })
    .sort({ createdAt: -1 })
    .lean();
  const inviters = await findUsersByIds(rows.map((r) => r.invitedBy));
  const result: MyInvitation[] = [];
  for (const row of rows) {
    const workspace = await findWorkspaceBrief(row.workspaceId);
    if (!workspace || workspace.state !== 'active') continue;
    result.push({
      id: row._id,
      workspaceName: workspace.name,
      role: row.role,
      inviterName: displayName(inviters.get(row.invitedBy)),
      expiresAt: row.expiresAt,
    });
  }
  return result;
}

export const INVITE_HOUR = HOUR;

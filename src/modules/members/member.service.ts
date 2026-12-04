// File: src/modules/members/member.service.ts

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { forbidden, notFound } from '../../errors/http-errors.js';
import type { Role } from '../../shared/enums/index.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { requestCode, verifyCode, type CodeSent } from '../auth/otp.service.js';
import { enqueueOutbox } from '../outbox/outbox.service.js';
import { displayName, findUserBrief, findUsersByIds } from '../users/user.service.js';
import { countWorkspacesOwnedBy, swapWorkspaceOwner } from '../workspaces/workspace.service.js';

import { roleLabel } from './invitation.email.js';
import {
  countOwners,
  endMembership,
  findActiveMembership,
  listActiveMembers,
  setRole,
  type MembershipRow,
} from './membership.service.js';

/**
 * Members (P-12, P-13) and ownership transfer (P-14).
 * Open tasks move to the Owner when someone is removed or leaves; that step is added with the
 * tasks module (Week 3).
 */

export interface WorkspaceRef {
  id: string;
  name: string;
  ownerUserId: string;
}

export interface MemberView {
  membershipId: string;
  userId: string;
  name: string;
  email: string;
  role: Role;
  joinedAt: Date;
}

export async function listMembers(workspaceId: string): Promise<MemberView[]> {
  const members = await listActiveMembers(workspaceId);
  const users = await findUsersByIds(members.map((m) => m.userId));
  return members.map((m) => {
    const user = users.get(m.userId);
    return {
      membershipId: m.id,
      userId: m.userId,
      name: displayName(user),
      email: user?.email ?? '',
      role: m.role,
      joinedAt: m.joinedAt,
    };
  });
}

const ownerRoleLocked = () => new AppError({ status: 409, code: 'OWNER_ROLE_LOCKED', messageId: 'MB-17' });

async function loadTarget(workspaceId: string, membershipId: string): Promise<MembershipRow> {
  const target = await findActiveMembership(workspaceId, membershipId);
  if (!target) throw notFound('MEMBER_NOT_FOUND');
  if (target.role === 'owner') throw ownerRoleLocked();
  return target;
}

/** P-12 step 2 (Owner only; checked by permit). */
export async function changeRole(input: {
  workspace: WorkspaceRef;
  membershipId: string;
  role: 'member' | 'admin';
  actor: AuditActor;
}): Promise<{ name: string; role: string }> {
  const target = await loadTarget(input.workspace.id, input.membershipId);
  const name = displayName(await findUserBrief(target.userId));
  if (target.role === input.role) return { name, role: roleLabel(input.role) };

  await withTransaction(async (session) => {
    const changed = await setRole(input.workspace.id, target.id, target.role, input.role, session);
    if (!changed) throw notFound('MEMBER_NOT_FOUND');
    await recordAudit(
      input.actor,
      {
        action: 'ROLE_CHANGED',
        workspaceId: input.workspace.id,
        entityType: 'membership',
        entityId: target.id,
        metadata: { userId: target.userId, from: target.role, to: input.role },
      },
      session,
    );
  });
  return { name, role: roleLabel(input.role) };
}

/** P-12 step 3. Admins may remove Members only; removing an Admin needs the Owner (GEN-03). */
export async function removeMember(input: {
  workspace: WorkspaceRef;
  membershipId: string;
  actorRole: Role;
  actor: AuditActor;
}): Promise<{ name: string }> {
  const target = await loadTarget(input.workspace.id, input.membershipId);
  if (target.role === 'admin' && input.actorRole !== 'owner') throw forbidden();
  const name = displayName(await findUserBrief(target.userId));

  await withTransaction(async (session) => {
    const ended = await endMembership(input.workspace.id, target.id, 'removed', session);
    if (!ended) throw notFound('MEMBER_NOT_FOUND');
    await recordAudit(
      input.actor,
      {
        action: 'MEMBER_REMOVED',
        workspaceId: input.workspace.id,
        entityType: 'membership',
        entityId: target.id,
        metadata: { userId: target.userId, role: target.role },
      },
      session,
    );
  });
  return { name };
}

/** P-13. The Owner can't leave (MB-19). */
export async function leaveWorkspace(input: {
  workspace: WorkspaceRef;
  membershipId: string;
  role: Role;
  actor: AuditActor;
}): Promise<void> {
  if (input.role === 'owner')
    throw new AppError({ status: 409, code: 'OWNER_CANNOT_LEAVE', messageId: 'MB-19' });
  await withTransaction(async (session) => {
    const ended = await endMembership(input.workspace.id, input.membershipId, 'left', session);
    if (!ended) throw notFound('MEMBER_NOT_FOUND');
    await recordAudit(
      input.actor,
      {
        action: 'MEMBER_LEFT',
        workspaceId: input.workspace.id,
        entityType: 'membership',
        entityId: input.membershipId,
      },
      session,
    );
  });
}

// ---------------------------------------------------------------------------------------------
// P-14 Transfer ownership
// ---------------------------------------------------------------------------------------------

interface TransferCheck {
  workspace: WorkspaceRef;
  newOwnerMembershipId: string;
  confirmName: string;
}

async function checkTransfer(input: TransferCheck): Promise<{ target: MembershipRow; targetName: string }> {
  const target = await findActiveMembership(input.workspace.id, input.newOwnerMembershipId);
  if (!target || target.role !== 'admin') {
    throw new AppError({
      status: 422,
      code: 'NEW_OWNER_NOT_ADMIN',
      messageId: 'WS-09',
      field: 'newOwnerMembershipId',
    });
  }
  if (input.confirmName !== input.workspace.name) {
    throw new AppError({
      status: 422,
      code: 'CONFIRM_NAME_MISMATCH',
      messageId: 'WS-06',
      field: 'confirmName',
    });
  }
  const targetName = displayName(await findUserBrief(target.userId));
  if ((await countWorkspacesOwnedBy(target.userId)) >= cfg.get('CFG-12')) {
    throw new AppError({
      status: 422,
      code: 'NEW_OWNER_LIMIT',
      messageId: 'WS-13',
      field: 'newOwnerMembershipId',
      params: { name: targetName },
    });
  }
  return { target, targetName };
}

/** P-14 steps 2–3: checks, then emails the Owner a code. */
export async function requestTransferCode(
  input: TransferCheck & { ownerEmail: string; ip: string },
): Promise<CodeSent> {
  await checkTransfer(input);
  return requestCode({ email: input.ownerEmail, purpose: 'sign_in', ip: input.ip });
}

/**
 * P-14 step 4, in one transaction: the new person becomes Owner, the old Owner becomes Admin.
 * ownerUserId only moves if it is still the caller, and the transaction aborts unless exactly
 * one Owner remains (BR-14.1, AC-14.2).
 */
export async function transferOwnership(
  input: TransferCheck & {
    ownerUserId: string;
    ownerMembershipId: string;
    ownerEmail: string;
    code: string;
    actor: AuditActor;
  },
): Promise<{ name: string; workspace: string }> {
  const { target, targetName } = await checkTransfer(input);
  const outcome = await verifyCode({ email: input.ownerEmail, purpose: 'sign_in', code: input.code });
  if (!outcome.ok) throw outcome.error;

  const changed = () => new AppError({ status: 409, code: 'OWNERSHIP_CHANGED', messageId: 'GEN-01' });
  await withTransaction(async (session) => {
    if (!(await swapWorkspaceOwner(input.workspace.id, input.ownerUserId, target.userId, session)))
      throw changed();
    if (!(await setRole(input.workspace.id, target.id, 'admin', 'owner', session))) throw changed();
    if (!(await setRole(input.workspace.id, input.ownerMembershipId, 'owner', 'admin', session)))
      throw changed();
    if ((await countOwners(input.workspace.id, session)) !== 1) throw changed();

    await recordAudit(
      input.actor,
      {
        action: 'OWNERSHIP_TRANSFERRED',
        workspaceId: input.workspace.id,
        entityType: 'workspace',
        entityId: input.workspace.id,
        metadata: { fromUserId: input.ownerUserId, toUserId: target.userId },
      },
      session,
    );

    // P-14 step 5: both people get an email (in-app notifications arrive in Week 4).
    const targetUser = await findUserBrief(target.userId);
    const text = `${targetName} is now the Owner of ${input.workspace.name}. The previous Owner is now an Admin.`;
    for (const to of [input.ownerEmail, targetUser?.email].filter((e): e is string => Boolean(e))) {
      await enqueueOutbox(
        'email.send',
        {
          to,
          subject: `Ownership of ${input.workspace.name} has changed`,
          text,
          tag: 'ownership-transferred',
        },
        { session, workspaceId: input.workspace.id },
      );
    }
  });
  return { name: targetName, workspace: input.workspace.name };
}

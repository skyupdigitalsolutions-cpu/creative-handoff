// File: src/modules/users/account.service.ts

import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { notFound, revisionConflict } from '../../errors/http-errors.js';
import type { Role, WorkspaceState } from '../../shared/enums/index.js';
import { formatIstDateTime } from '../../utils/dates.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { requestCode, verifyCode, type CodeSent } from '../auth/otp.service.js';
import { revokeAllUserSessions } from '../auth/session.service.js';
import {
  countOwnedWorkspaces,
  endAllMemberships,
  isActiveMember,
  listActiveMemberships,
} from '../members/membership.service.js';
import {
  findOpenableWorkspaceBySlug,
  findOpenableWorkspaces,
  findWorkspaceName,
} from '../workspaces/workspace.service.js';

import { toMe, type MeResponse } from './user.mapper.js';
import { DELETED_USER_NAME, User } from './user.model.js';

// ---------------------------------------------------------------------------------------------
// Profile (P-01 step 8, P-05). The user ID always comes from the session, never the request.
// ---------------------------------------------------------------------------------------------

export async function getMe(userId: string): Promise<MeResponse> {
  const user = await User.findById(userId).lean();
  if (!user || user.state === 'deleted') throw notFound('USER_NOT_FOUND');
  return toMe(user);
}

/** Name/terms step for a new account (P-01 step 8). Both are required. */
export async function completeProfile(userId: string, name: string): Promise<MeResponse> {
  const user = await User.findOneAndUpdate(
    { _id: userId, state: 'active' },
    { $set: { name, termsAcceptedAt: new Date() } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (!user) throw notFound('USER_NOT_FOUND');
  return toMe(user);
}

/** P-05: edit name and mobile with the rev check (G-10). */
export async function updateProfile(
  userId: string,
  rev: number,
  changes: { name?: string | undefined; mobile?: string | null | undefined },
): Promise<MeResponse> {
  const $set: Record<string, unknown> = {};
  if (changes.name !== undefined) $set.name = changes.name;
  if (changes.mobile !== undefined) $set.mobile = changes.mobile;
  const updated = await User.findOneAndUpdate(
    { _id: userId, state: 'active', rev },
    { $set },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (updated) return toMe(updated);

  const current = await User.findOne({ _id: userId, state: 'active' }).select({ updatedAt: 1 }).lean();
  if (!current) throw notFound('USER_NOT_FOUND');
  // Only the user can edit their own profile, so the other editor is them in another tab.
  throw revisionConflict({ name: 'You', time: formatIstDateTime(current.updatedAt) });
}

// ---------------------------------------------------------------------------------------------
// Choose / switch workspace (P-04)
// ---------------------------------------------------------------------------------------------

export interface MyWorkspace {
  id: string;
  slug: string;
  name: string;
  logoKey: string | null;
  role: Role;
  state: WorkspaceState;
}

export interface WorkspaceChoice {
  workspaces: MyWorkspace[];
  /** Slug to open now, or null when the user must pick (or has none: AU-19). */
  open: string | null;
  /** AU-19 when there are no workspaces; AU-20 when the last workspace was lost. */
  notice:
    { messageId: 'AU-19' } | { messageId: 'AU-20'; params: { workspace: string; other: string } } | null;
}

export async function listMyWorkspaces(userId: string): Promise<MyWorkspace[]> {
  const memberships = await listActiveMemberships(userId);
  const roleByWorkspace = new Map(memberships.map((m) => [m.workspaceId, m.role]));
  const workspaces = await findOpenableWorkspaces([...roleByWorkspace.keys()]);
  return workspaces.map((w) => ({ ...w, role: roleByWorkspace.get(w.id) ?? 'member' }));
}

/** P-04 steps 1–4. */
export async function chooseWorkspace(userId: string): Promise<WorkspaceChoice> {
  const [user, workspaces] = await Promise.all([
    User.findById(userId).select({ lastWorkspaceId: 1 }).lean(),
    listMyWorkspaces(userId),
  ]);
  if (workspaces.length === 0) return { workspaces, open: null, notice: { messageId: 'AU-19' } };

  const lastId = user?.lastWorkspaceId ?? null;
  const last = lastId ? workspaces.find((w) => w.id === lastId) : undefined;
  if (last) return { workspaces, open: last.slug, notice: null };

  const first = workspaces[0] as MyWorkspace;
  if (lastId) {
    // The remembered workspace is no longer accessible (AU-20): open the next one.
    const lostName = await findWorkspaceName(lastId);
    return {
      workspaces,
      open: first.slug,
      notice: { messageId: 'AU-20', params: { workspace: lostName ?? 'that workspace', other: first.name } },
    };
  }
  return { workspaces, open: workspaces.length === 1 ? first.slug : null, notice: null };
}

/** P-04 step 6: remember the workspace the user switched to. Must be an Active membership. */
export async function setLastWorkspace(userId: string, slug: string): Promise<void> {
  const workspace = await findOpenableWorkspaceBySlug(slug);
  if (!workspace || !(await isActiveMember(workspace.id, userId))) throw notFound('WORKSPACE_NOT_FOUND');
  await User.updateOne({ _id: userId }, { $set: { lastWorkspaceId: workspace.id } });
}

// ---------------------------------------------------------------------------------------------
// Delete my account (P-06)
// ---------------------------------------------------------------------------------------------

async function assertOwnsNoWorkspace(userId: string): Promise<void> {
  const owned = await countOwnedWorkspaces(userId);
  if (owned > 0) {
    throw new AppError({
      status: 409,
      code: 'OWNS_WORKSPACES',
      messageId: 'AU-16',
      params: { count: owned },
    });
  }
}

/** P-06 steps 2–3: after typing DELETE, email a fresh code. */
export async function requestDeletionCode(userId: string, email: string, ip: string): Promise<CodeSent> {
  await assertOwnsNoWorkspace(userId);
  return requestCode({ email, purpose: 'sign_in', ip, emailKind: 'account_deletion' });
}

/**
 * P-06 step 4, in one transaction: end memberships, end sessions, remove name/email/mobile,
 * mark Deleted, audit USER_DELETED. The old email can then sign up fresh (AC-06.2).
 * (Open tasks are reassigned to each workspace Owner once the tasks module exists, Week 3.)
 */
export async function confirmDeletion(input: {
  userId: string;
  email: string;
  code: string;
  actor: AuditActor;
}): Promise<void> {
  await assertOwnsNoWorkspace(input.userId);
  const outcome = await verifyCode({ email: input.email, purpose: 'sign_in', code: input.code });
  if (!outcome.ok) throw outcome.error;

  await withTransaction(async (session) => {
    const now = new Date();
    await endAllMemberships(input.userId, 'account_deleted', session);
    await revokeAllUserSessions(input.userId, 'account_deleted', { session });
    await User.updateOne(
      { _id: input.userId },
      {
        $set: {
          name: DELETED_USER_NAME,
          email: `deleted+${input.userId}@deleted.invalid`,
          mobile: null,
          state: 'deleted',
          deletedAt: now,
          lastWorkspaceId: null,
        },
      },
      { session },
    );
    // BR-06.2: the audit record keeps the user ID but no name or email.
    await recordAudit(
      input.actor,
      { action: 'USER_DELETED', workspaceId: null, entityType: 'user', entityId: input.userId },
      session,
    );
  });
}

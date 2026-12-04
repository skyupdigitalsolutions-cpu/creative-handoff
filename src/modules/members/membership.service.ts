// File: src/modules/members/membership.service.ts

import type { ClientSession } from 'mongoose';

import type { Role } from '../../shared/enums/index.js';

import { Membership } from './membership.model.js';

/**
 * Membership queries other modules may use (module boundary: they never import the model).
 * Queries across all of a user's workspaces opt out of the tenant check explicitly.
 */

export interface MembershipRow {
  id: string;
  workspaceId: string;
  userId: string;
  role: Role;
  joinedAt: Date;
}

const toRow = (m: {
  _id: string;
  workspaceId: string;
  userId: string;
  role: Role;
  joinedAt: Date;
}): MembershipRow => ({
  id: m._id,
  workspaceId: m.workspaceId,
  userId: m.userId,
  role: m.role,
  joinedAt: m.joinedAt,
});

export async function listActiveMemberships(userId: string): Promise<{ workspaceId: string; role: Role }[]> {
  const memberships = await Membership.find({ userId, state: 'active' })
    .select({ workspaceId: 1, role: 1 })
    .setOptions({ skipTenantCheck: true })
    .lean();
  return memberships.map((m) => ({ workspaceId: m.workspaceId, role: m.role }));
}

export async function isActiveMember(workspaceId: string, userId: string): Promise<boolean> {
  return Boolean(await Membership.exists({ workspaceId, userId, state: 'active' }));
}

/** Workspaces the user owns (any workspace state except Deleted, whose memberships are ended). */
export async function countOwnedWorkspaces(userId: string): Promise<number> {
  return Membership.countDocuments({ userId, role: 'owner', state: 'active' }).setOptions({
    skipTenantCheck: true,
  });
}

export async function endAllMemberships(
  userId: string,
  reason: 'account_deleted',
  session?: ClientSession,
): Promise<void> {
  await Membership.updateMany(
    { userId, state: 'active' },
    { $set: { state: 'ended', endedAt: new Date(), endedReason: reason } },
    session ? { session } : {},
  ).setOptions({ skipTenantCheck: true });
}

export async function addOwnerMembership(
  workspaceId: string,
  userId: string,
  session: ClientSession,
): Promise<void> {
  await Membership.create([{ workspaceId, userId, role: 'owner' }], { session });
}

/** Creates an Active membership. The unique index (BR-10.1) rejects a duplicate with code 11000. */
export async function addMembership(
  workspaceId: string,
  userId: string,
  role: Role,
  session: ClientSession,
): Promise<MembershipRow> {
  const [created] = await Membership.create([{ workspaceId, userId, role }], { session });
  if (!created) throw new Error('Membership was not created');
  return toRow(created);
}

export async function listActiveMembers(workspaceId: string): Promise<MembershipRow[]> {
  const rows = await Membership.find({ workspaceId, state: 'active' }).sort({ joinedAt: 1 }).lean();
  return rows.map(toRow);
}

export async function countActiveMembers(workspaceId: string, session?: ClientSession): Promise<number> {
  return Membership.countDocuments({ workspaceId, state: 'active' }).session(session ?? null);
}

export async function findActiveMembership(
  workspaceId: string,
  membershipId: string,
): Promise<MembershipRow | null> {
  const row = await Membership.findOne({ workspaceId, _id: membershipId, state: 'active' }).lean();
  return row ? toRow(row) : null;
}

export async function findActiveMembershipByUser(
  workspaceId: string,
  userId: string,
): Promise<MembershipRow | null> {
  const row = await Membership.findOne({ workspaceId, userId, state: 'active' }).lean();
  return row ? toRow(row) : null;
}

/** Changes a role only if the membership is still Active with the expected role. */
export async function setRole(
  workspaceId: string,
  membershipId: string,
  fromRole: Role,
  toRole: Role,
  session?: ClientSession,
): Promise<boolean> {
  const result = await Membership.updateOne(
    { workspaceId, _id: membershipId, state: 'active', role: fromRole },
    { $set: { role: toRole } },
    session ? { session } : {},
  );
  return result.modifiedCount === 1;
}

export async function endMembership(
  workspaceId: string,
  membershipId: string,
  reason: 'removed' | 'left',
  session?: ClientSession,
): Promise<boolean> {
  const result = await Membership.updateOne(
    { workspaceId, _id: membershipId, state: 'active' },
    { $set: { state: 'ended', endedAt: new Date(), endedReason: reason } },
    session ? { session } : {},
  );
  return result.modifiedCount === 1;
}

export async function countOwners(workspaceId: string, session?: ClientSession): Promise<number> {
  return Membership.countDocuments({ workspaceId, role: 'owner', state: 'active' }).session(session ?? null);
}

/** User IDs of the Owner and Admins, e.g. for security notifications (NT-03). */
export async function listManagerUserIds(workspaceId: string): Promise<string[]> {
  const rows = await Membership.find({ workspaceId, state: 'active', role: { $in: ['owner', 'admin'] } })
    .select({ userId: 1 })
    .lean();
  return rows.map((r) => r.userId);
}
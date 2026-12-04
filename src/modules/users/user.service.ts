// File: src/modules/users/user.service.ts

import type { ClientSession } from 'mongoose';

import type { UserState } from '../../shared/enums/index.js';

import type { UserLike } from './user.mapper.js';
import { User } from './user.model.js';

/**
 * User lookups other modules may use (module boundary: they never import the User model).
 */

export interface UserForSignIn extends UserLike {
  state: UserState;
}

export async function findUserByEmail(email: string): Promise<UserForSignIn | null> {
  return User.findOne({ email }).lean();
}

export async function createUser(email: string, session?: ClientSession): Promise<UserForSignIn> {
  const [created] = await User.create([{ email }], session ? { session } : {});
  if (!created) throw new Error('User was not created');
  return created.toObject();
}

export async function findUserState(userId: string): Promise<UserState | null> {
  const user = await User.findById(userId).select({ state: 1 }).lean();
  return user?.state ?? null;
}

export interface UserBrief {
  id: string;
  name: string | null;
  email: string;
  state: UserState;
}

/** Names and emails for lists (members, inviters). Missing IDs are simply absent. */
export async function findUsersByIds(ids: string[]): Promise<Map<string, UserBrief>> {
  if (ids.length === 0) return new Map();
  const users = await User.find({ _id: { $in: [...new Set(ids)] } })
    .select({ name: 1, email: 1, state: 1 })
    .lean();
  return new Map(
    users.map((u) => [u._id, { id: u._id, name: u.name ?? null, email: u.email, state: u.state }]),
  );
}

export async function findUserBrief(id: string): Promise<UserBrief | null> {
  return (await findUsersByIds([id])).get(id) ?? null;
}

export async function setLastWorkspaceId(
  userId: string,
  workspaceId: string,
  session?: ClientSession,
): Promise<void> {
  await User.updateOne(
    { _id: userId },
    { $set: { lastWorkspaceId: workspaceId } },
    session ? { session } : {},
  );
}

/** Display name: the user's name, or their email before the name step is done. */
export function displayName(user: { name?: string | null; email: string } | null | undefined): string {
  if (!user) return 'Deleted user';
  return user.name ?? user.email;
}

// File: tests/helpers/factories.ts

import { createSession } from '../../src/modules/auth/session.service.js';
import { Membership } from '../../src/modules/members/membership.model.js';
import { User } from '../../src/modules/users/user.model.js';
import { Workspace } from '../../src/modules/workspaces/workspace.model.js';
import type { LimitKind, PlanCode, Role, UserState, WorkspaceState } from '../../src/shared/enums/index.js';

/** Test data builders. Users are real User records with a real session and access token. */

export interface TestUser {
  id: string;
  email: string;
  token: string;
  sessionId: string;
  /** Refresh cookie value ("<sessionId>.<token>") for /auth/refresh tests. */
  refreshCookie: string;
  auth: { Authorization: string };
}

interface UserOptions {
  email?: string;
  name?: string | null;
  state?: UserState;
  /** false = new account that hasn't done the name/terms step yet. */
  profileComplete?: boolean;
}

export async function makeUser(options: UserOptions = {}): Promise<TestUser> {
  const suffix = Math.random().toString(36).slice(2, 10);
  const complete = options.profileComplete ?? true;
  const user = await User.create({
    email: options.email ?? `user-${suffix}@test.example`,
    name: complete ? (options.name ?? `Test User ${suffix}`) : null,
    termsAcceptedAt: complete ? new Date() : null,
    state: options.state ?? 'active',
  });
  const tokens = await createSession(user._id, { ip: '127.0.0.1', userAgent: 'vitest' });
  return {
    id: user._id,
    email: user.email,
    token: tokens.accessToken,
    sessionId: tokens.sessionId,
    refreshCookie: tokens.refreshCookie?.value ?? '',
    auth: { Authorization: `Bearer ${tokens.accessToken}` },
  };
}

interface WorkspaceOptions {
  owner?: TestUser;
  name?: string;
  planCode?: PlanCode;
  state?: WorkspaceState;
  overLimit?: LimitKind[];
}

export async function makeWorkspace(options: WorkspaceOptions = {}) {
  const owner = options.owner ?? (await makeUser());
  const suffix = Math.random().toString(36).slice(2, 8);
  const workspace = await Workspace.create({
    name: options.name ?? `Test Workspace ${suffix}`,
    slug: `test-ws-${suffix}`,
    ownerUserId: owner.id,
    planCode: options.planCode ?? 'free',
    state: options.state ?? 'active',
    overLimit: options.overLimit ?? [],
    createdBy: owner.id,
  });
  await addMember(workspace._id, owner, 'owner');
  return { workspace, owner };
}

export async function addMember(workspaceId: string, user: { id: string }, role: Role) {
  return Membership.create({ workspaceId, userId: user.id, role });
}

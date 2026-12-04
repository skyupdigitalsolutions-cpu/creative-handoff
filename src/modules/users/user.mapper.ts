// File: src/modules/users/user.mapper.ts

import { isProfileComplete } from './user.model.js';

/** The signed-in user's own profile as returned by the API. Never includes other users' data. */
export interface MeResponse {
  id: string;
  email: string;
  name: string | null;
  mobile: string | null;
  profileComplete: boolean;
  isPlatformAdmin: boolean;
  lastWorkspaceId: string | null;
  rev: number;
  createdAt: Date;
}

/** The fields the mapper reads; works with lean objects and documents alike. */
export interface UserLike {
  _id: string;
  email: string;
  name?: string | null;
  mobile?: string | null;
  termsAcceptedAt?: Date | null;
  isPlatformAdmin?: boolean;
  lastWorkspaceId?: string | null;
  rev?: number;
  createdAt: Date;
}

export function toMe(user: UserLike): MeResponse {
  return {
    id: user._id,
    email: user.email,
    name: user.name ?? null,
    mobile: user.mobile ?? null,
    profileComplete: isProfileComplete(user),
    isPlatformAdmin: user.isPlatformAdmin ?? false,
    lastWorkspaceId: user.lastWorkspaceId ?? null,
    rev: user.rev ?? 0,
    createdAt: user.createdAt,
  };
}

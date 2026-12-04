// File: src/permissions/matrix.ts

import type { Role } from '../shared/enums/index.js';

/**
 * Permission matrix (BPD §3.2) as data. The server enforces every cell (G-13); the frontend
 * hides buttons for actions the role can't take, using the same matrix via OpenAPI.
 *
 * Each action lists:
 *   all – roles that may act on any record in the workspace
 *   own – roles that may act only on records they created/own (services check ownership)
 *
 * Guest reviewers and platform admins don't use this matrix: guests act only through a review
 * link (Week 2–3) and platform admins through /admin routes (Week 4).
 */

export type PermissionScope = 'all' | 'own';

interface Rule {
  all: readonly Role[];
  own?: readonly Role[];
}

const OWNER: readonly Role[] = ['owner'];
const OWNER_ADMIN: readonly Role[] = ['owner', 'admin'];
const EVERYONE: readonly Role[] = ['owner', 'admin', 'member'];

export const PERMISSIONS = {
  // ---------- Workspace ----------
  'workspace:view': { all: EVERYONE },
  'workspace:update-settings': { all: OWNER_ADMIN }, // P-08
  'workspace:update-utm-rules': { all: OWNER_ADMIN }, // P-29
  'workspace:manage-billing': { all: OWNER }, // P-52 to P-56
  'workspace:transfer-ownership': { all: OWNER }, // P-14
  'workspace:delete': { all: OWNER }, // P-15
  'workspace:view-audit': { all: OWNER_ADMIN },

  // ---------- Members ----------
  'members:view': { all: EVERYONE },
  'members:invite-member': { all: OWNER_ADMIN }, // P-09
  'members:invite-admin': { all: OWNER }, // P-09
  // Admins may resend/revoke only Member-role invitations; the service checks the invitation's role.
  'invitations:manage': { all: OWNER, own: ['admin'] }, // P-11
  'members:change-role': { all: OWNER }, // P-12
  'members:remove-member': { all: OWNER_ADMIN }, // P-12
  'members:remove-admin': { all: OWNER }, // P-12
  'members:leave': { all: ['admin', 'member'] }, // P-13 (Owner must transfer first)

  // ---------- Projects ----------
  'projects:view': { all: EVERYONE },
  'projects:create': { all: EVERYONE }, // P-16
  'projects:update': { all: OWNER_ADMIN, own: ['member'] }, // P-17
  'projects:organise': { all: EVERYONE }, // P-18 folders and tags
  'projects:archive': { all: OWNER_ADMIN }, // P-19
  'projects:delete': { all: OWNER_ADMIN }, // P-20 (and restore)

  // ---------- Assets ----------
  'assets:view': { all: EVERYONE }, // P-24 browse, preview, download
  'assets:upload': { all: EVERYONE }, // P-21, P-41
  'assets:edit': { all: EVERYONE }, // P-25 to P-27, P-30
  'assets:retry-processing': { all: OWNER_ADMIN, own: ['member'] }, // P-23
  // Member: own asset only, and only if no version has a decision (service checks).
  'assets:delete': { all: OWNER_ADMIN, own: ['member'] }, // P-28
  'assets:restore': { all: OWNER_ADMIN }, // P-28

  // ---------- Review ----------
  'review-links:create': { all: EVERYONE }, // P-31
  'review-links:manage': { all: OWNER_ADMIN, own: ['member'] }, // P-32 edit / revoke
  'comments:create': { all: EVERYONE }, // P-34
  'comments:change-status': { all: EVERYONE }, // P-39
  'comments:edit-own': { all: [], own: EVERYONE }, // P-40
  'decisions:record-on-behalf': { all: OWNER_ADMIN }, // P-38

  // ---------- Export and tasks ----------
  'exports:create': { all: EVERYONE }, // P-43, P-44
  'tasks:view': { all: EVERYONE }, // P-47
  'tasks:create': { all: EVERYONE }, // P-45
  // Member: only if assignee or creator (service checks).
  'tasks:update': { all: OWNER_ADMIN, own: ['member'] }, // P-46
} as const satisfies Record<string, Rule>;

export type PermissionAction = keyof typeof PERMISSIONS;

/** Returns the scope the role has for the action, or null if the role may not do it at all. */
export function scopeFor(role: Role, action: PermissionAction): PermissionScope | null {
  const rule: Rule = PERMISSIONS[action];
  if (rule.all.includes(role)) return 'all';
  if (rule.own?.includes(role)) return 'own';
  return null;
}

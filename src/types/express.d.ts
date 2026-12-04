// File: src/types/express.d.ts

import type { PermissionScope } from '../permissions/matrix.js';
import type { LimitKind, PlanCode, Role, WorkspaceState } from '../shared/enums/index.js';

/**
 * Extra properties our middleware puts on every Express request.
 */
declare global {
  namespace Express {
    interface Request {
      /** Unique ID for this request, also in the X-Request-Id header and every error (G-05). */
      requestId: string;

      /** Set by `authenticate`: who is calling. */
      auth?: {
        userId: string;
        sessionId: string;
      };

      /** Set by `authenticate`: the signed-in user, re-read on every request (BR-03.2). */
      user?: {
        id: string;
        email: string;
        name: string | null;
        profileComplete: boolean;
        isPlatformAdmin: boolean;
      };

      /** Set by `resolveTenant` on /w/:slug routes. Derived from membership, never from client input (G-16). */
      workspace?: {
        id: string;
        slug: string;
        name: string;
        state: WorkspaceState;
        planCode: PlanCode;
        overLimit: LimitKind[];
        ownerUserId: string;
        settings: Record<string, unknown>;
      };

      /** Set by `resolveTenant`: the caller's membership in req.workspace. */
      membership?: {
        id: string;
        role: Role;
      };

      /**
       * Set by `permit()`: 'all' when the role may act on any record, 'own' when only on records
       * the caller owns (e.g. a Member editing their own project). Services must honour it.
       */
      permissionScope?: PermissionScope;
    }
  }
}

export {};

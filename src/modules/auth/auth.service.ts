// File: src/modules/auth/auth.service.ts

import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { logger } from '../../lib/logger.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { toMe, type MeResponse, type UserLike } from '../users/user.mapper.js';
import { createUser, findUserByEmail } from '../users/user.service.js';

import { requestCode, verifyCode, type CodeSent } from './otp.service.js';
import { createSession, type ClientInfo, type IssuedTokens } from './session.service.js';

/** P-01 steps 2–4: send a sign-in code. Same response whether or not the email has an account. */
export async function requestSignInCode(email: string, ip: string): Promise<CodeSent> {
  return requestCode({ email, purpose: 'sign_in', ip });
}

export interface SignInResult {
  tokens: IssuedTokens;
  user: MeResponse;
  isNewUser: boolean;
}

/**
 * P-01 steps 7–9: check the code, create the account if needed, start the session.
 * A Disabled account gets AU-08 only after a correct code, so the page never reveals which
 * emails have accounts (AC-01.7). New accounts still need the name/terms step.
 */
export async function signInWithCode(input: {
  email: string;
  code: string;
  client: ClientInfo;
  actor: AuditActor;
}): Promise<SignInResult> {
  const outcome = await verifyCode({ email: input.email, purpose: 'sign_in', code: input.code });
  if (!outcome.ok) {
    if (outcome.locked) {
      const existing = await findUserByEmail(input.email);
      await recordAudit(input.actor, {
        action: 'LOGIN_LOCKED',
        workspaceId: null,
        entityType: 'user',
        entityId: existing?._id ?? null,
        metadata: { reason: 'too_many_incorrect_codes' },
      }).catch((error: unknown) => logger.error({ err: error }, 'Could not audit LOGIN_LOCKED'));
    }
    throw outcome.error;
  }

  const existing = await findUserByEmail(input.email);
  if (existing?.state === 'disabled') {
    throw new AppError({ status: 403, code: 'USER_DISABLED', messageId: 'AU-08' });
  }

  return withTransaction(async (session) => {
    let user: UserLike;
    let isNewUser = false;
    if (existing) {
      user = existing;
    } else {
      user = await createUser(input.email, session);
      isNewUser = true;
      await recordAudit(
        { ...input.actor, actorType: 'user', actorId: user._id },
        { action: 'USER_CREATED', workspaceId: null, entityType: 'user', entityId: user._id },
        session,
      );
    }

    const tokens = await createSession(user._id, input.client, session);
    await recordAudit(
      { ...input.actor, actorType: 'user', actorId: user._id },
      {
        action: 'LOGIN_SUCCESS',
        workspaceId: null,
        entityType: 'session',
        entityId: tokens.sessionId,
        metadata: { method: 'email_code', newUser: isNewUser },
      },
      session,
    );
    return { tokens, user: toMe(user), isNewUser };
  });
}

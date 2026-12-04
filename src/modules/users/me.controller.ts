// File: src/modules/users/me.controller.ts

import type { RequestHandler } from 'express';

import { notFound, unauthorized } from '../../errors/http-errors.js';
import { clientIp } from '../../middleware/rate-limit.js';
import { validated } from '../../middleware/validate.js';
import {
  CompleteProfileBody,
  ConfirmDeletionBody,
  LastWorkspaceBody,
  RequestDeletionCodeBody,
  SessionIdParams,
  UpdateProfileBody,
} from '../../shared/schemas/auth.js';
import { formatMessage } from '../../shared/messages/index.js';
import { actorFromRequest } from '../audit/audit.service.js';
import { clearRefreshCookie } from '../auth/refresh-cookie.js';
import { listSessions, revokeAllUserSessions, revokeUserSession } from '../auth/session.service.js';

import {
  chooseWorkspace,
  completeProfile,
  confirmDeletion,
  getMe,
  requestDeletionCode,
  setLastWorkspace,
  updateProfile,
} from './account.service.js';

/** The signed-in caller; `authenticate` guarantees both are set on /me routes. */
function caller(req: Parameters<RequestHandler>[0]) {
  if (!req.auth || !req.user) throw unauthorized();
  return { userId: req.auth.userId, sessionId: req.auth.sessionId, email: req.user.email };
}

export const getMeHandler: RequestHandler = async (req, res) => {
  res.json(await getMe(caller(req).userId));
};

/** POST /me/complete-profile — P-01 step 8 (name + terms). */
export const completeProfileHandler = validated({ body: CompleteProfileBody }, async ({ body }, req, res) => {
  res.json(await completeProfile(caller(req).userId, body.name));
});

/** PATCH /me — P-05. */
export const updateProfileHandler = validated({ body: UpdateProfileBody }, async ({ body }, req, res) => {
  const user = await updateProfile(caller(req).userId, body.rev, { name: body.name, mobile: body.mobile });
  res.json({ ...user, messageId: 'GEN-11', message: formatMessage('GEN-11') });
});

/** GET /me/sessions — P-03 step 7. */
export const listSessionsHandler: RequestHandler = async (req, res) => {
  const { userId, sessionId } = caller(req);
  res.json({ sessions: await listSessions(userId, sessionId) });
};

/** DELETE /me/sessions/:sessionId — sign out one session (own sessions only). */
export const revokeSessionHandler = validated({ params: SessionIdParams }, async ({ params }, req, res) => {
  const { userId } = caller(req);
  if (!(await revokeUserSession(userId, params.sessionId))) throw notFound('SESSION_NOT_FOUND');
  res.status(204).end();
});

/** POST /me/sessions/sign-out-others — "Sign out all other sessions". */
export const signOutOthersHandler: RequestHandler = async (req, res) => {
  const { userId, sessionId } = caller(req);
  const count = await revokeAllUserSessions(userId, 'signed_out_elsewhere', { exceptSessionId: sessionId });
  res.json({ signedOut: count });
};

/** GET /me/workspaces — P-04: the user's workspaces and which one to open. */
export const myWorkspacesHandler: RequestHandler = async (req, res) => {
  const choice = await chooseWorkspace(caller(req).userId);
  const notice = choice.notice
    ? {
        ...choice.notice,
        message: formatMessage(
          choice.notice.messageId,
          'params' in choice.notice ? choice.notice.params : {},
        ),
      }
    : null;
  res.json({ ...choice, notice });
};

/** PUT /me/last-workspace — P-04 step 6. */
export const lastWorkspaceHandler = validated({ body: LastWorkspaceBody }, async ({ body }, req, res) => {
  await setLastWorkspace(caller(req).userId, body.slug);
  res.status(204).end();
});

/** POST /me/deletion/code — P-06 steps 2–3. */
export const deletionCodeHandler = validated({ body: RequestDeletionCodeBody }, async (_input, req, res) => {
  const { userId, email } = caller(req);
  const sent = await requestDeletionCode(userId, email, clientIp(req));
  const params = { n: sent.digits, email: sent.email, minutes: sent.expiresInMinutes };
  res.status(202).json({ ...sent, messageId: 'AU-01', message: formatMessage('AU-01', params), params });
});

/** POST /me/deletion/confirm — P-06 step 4. */
export const confirmDeletionHandler = validated({ body: ConfirmDeletionBody }, async ({ body }, req, res) => {
  const { userId, email } = caller(req);
  await confirmDeletion({ userId, email, code: body.code, actor: actorFromRequest(req) });
  clearRefreshCookie(res);
  res.json({ messageId: 'AU-18', message: formatMessage('AU-18') });
});

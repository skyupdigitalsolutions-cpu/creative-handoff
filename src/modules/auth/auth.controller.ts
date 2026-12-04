// File: src/modules/auth/auth.controller.ts

import type { RequestHandler } from 'express';

import { isAppError } from '../../errors/app-error.js';
import { clientIp } from '../../middleware/rate-limit.js';
import { validated } from '../../middleware/validate.js';
import { RequestCodeBody, VerifyCodeBody } from '../../shared/schemas/auth.js';
import { formatMessage } from '../../shared/messages/index.js';
import { actorFromRequest } from '../audit/audit.service.js';

import { requestSignInCode, signInWithCode } from './auth.service.js';
import { clearRefreshCookie, readRefreshCookie, setRefreshCookie } from './refresh-cookie.js';
import { refreshSession, signOutByCookie } from './session.service.js';

/** POST /auth/code — P-01 steps 2–5. */
export const requestCodeHandler = validated({ body: RequestCodeBody }, async ({ body }, req, res) => {
  const sent = await requestSignInCode(body.email, clientIp(req));
  const params = { n: sent.digits, email: sent.email, minutes: sent.expiresInMinutes };
  res.status(202).json({ ...sent, messageId: 'AU-01', message: formatMessage('AU-01', params), params });
});

/** POST /auth/verify — P-01 steps 6–9. */
export const verifyCodeHandler = validated({ body: VerifyCodeBody }, async ({ body }, req, res) => {
  const result = await signInWithCode({
    email: body.email,
    code: body.code,
    client: { ip: clientIp(req), userAgent: req.get('user-agent') ?? null },
    actor: actorFromRequest(req),
  });
  if (result.tokens.refreshCookie) setRefreshCookie(res, result.tokens.refreshCookie);
  res.json({
    accessToken: result.tokens.accessToken,
    accessTokenExpiresIn: result.tokens.accessTokenExpiresIn,
    user: result.user,
    isNewUser: result.isNewUser,
  });
});

/** POST /auth/refresh — P-03 steps 3–4. A failed refresh also clears the cookie. */
export const refreshHandler: RequestHandler = async (req, res) => {
  try {
    const tokens = await refreshSession(readRefreshCookie(req), actorFromRequest(req));
    if (tokens.refreshCookie) setRefreshCookie(res, tokens.refreshCookie);
    res.json({ accessToken: tokens.accessToken, accessTokenExpiresIn: tokens.accessTokenExpiresIn });
  } catch (error) {
    if (isAppError(error) && (error.status === 401 || error.status === 403)) clearRefreshCookie(res);
    throw error;
  }
};

/** POST /auth/sign-out — P-03 step 6. Always succeeds and clears the cookie. */
export const signOutHandler: RequestHandler = async (req, res) => {
  await signOutByCookie(readRefreshCookie(req));
  clearRefreshCookie(res);
  res.json({ messageId: 'AU-13', message: formatMessage('AU-13') });
};

// File: src/modules/auth/otp.service.ts

import { cfg } from '../../config/cfg.service.js';
import { AppError } from '../../errors/app-error.js';
import { hashesEqual, hashSecret, randomDigits } from '../../lib/crypto.js';
import { sendEmail } from '../../lib/email/index.js';
import { consumeLimit, getCooldown, refundLimit, setCooldown } from '../../lib/limits.js';
import { logger } from '../../lib/logger.js';
import type { OtpPurpose } from '../../shared/enums/index.js';
import { humanizeWait } from '../../utils/duration.js';

import { OtpChallenge } from './otp-challenge.model.js';
import { otpEmail } from './otp.email.js';

/**
 * Email codes (P-01; reused by P-06, P-14 and P-35).
 *
 * The code email is sent directly, not through the outbox: the user is waiting on the
 * screen for it, and the BPD needs AU-07 shown immediately if the provider fails.
 */

const HOUR = 3600;

export interface CodeRequest {
  email: string;
  purpose: OtpPurpose;
  ip: string;
  /** Wording of the email; account deletion still uses purpose sign_in (P-06 step 3). */
  emailKind?: 'sign_in' | 'account_deletion';
  shareLinkId?: string | null;
}

export interface CodeSent {
  email: string;
  digits: number;
  expiresInMinutes: number;
  resendAfterSec: number;
}

const cooldownKey = (purpose: OtpPurpose, email: string) => `otp:${purpose}:${email}`;

function tooManyRequests(retryAfterSec: number): AppError {
  return new AppError({
    status: 429,
    code: 'OTP_TOO_MANY_REQUESTS',
    messageId: 'AU-06',
    params: { wait: humanizeWait(retryAfterSec), retryAfterSec },
  });
}

function lockedOut(retryAfterSec: number): AppError {
  return new AppError({
    status: 429,
    code: 'OTP_LOCKED',
    messageId: 'AU-04',
    params: { wait: humanizeWait(retryAfterSec), retryAfterSec },
  });
}

/** Steps 3–4 of P-01. The response never depends on whether an account exists (BR-01.1). */
export async function requestCode(input: CodeRequest): Promise<CodeSent> {
  const { email, purpose } = input;
  const cooldownSec = cfg.get('CFG-07');

  const cooldown = await getCooldown(cooldownKey(purpose, email));
  if (cooldown) {
    throw cooldown.reason === 'wrong_codes'
      ? lockedOut(cooldown.retryAfterSec)
      : tooManyRequests(cooldown.retryAfterSec);
  }

  // Resend wait (CFG-04): the newest code must be at least this old.
  const resendWaitSec = cfg.get('CFG-04');
  const newest = await OtpChallenge.findOne({ email, purpose, usedAt: null, cancelledAt: null })
    .sort({ createdAt: -1 })
    .lean();
  if (newest) {
    const ageSec = (Date.now() - newest.createdAt.getTime()) / 1000;
    if (ageSec < resendWaitSec) {
      const seconds = Math.ceil(resendWaitSec - ageSec);
      throw new AppError({
        status: 429,
        code: 'OTP_RESEND_TOO_SOON',
        messageId: 'AU-05',
        params: { seconds, retryAfterSec: seconds },
      });
    }
  }

  // Per-email (CFG-05) and per-IP (CFG-06) limits; hitting one starts the CFG-07 cool-down.
  const perEmail = cfg.get('CFG-05');
  const perIp = cfg.get('CFG-06');
  const emailLimit = await consumeLimit(`otp-email-${purpose}`, email, perEmail, HOUR);
  if (!emailLimit.ok) {
    await setCooldown(cooldownKey(purpose, email), 'too_many_requests', cooldownSec);
    throw tooManyRequests(cooldownSec);
  }
  const ipLimit = await consumeLimit('otp-ip', input.ip, perIp, HOUR);
  if (!ipLimit.ok) {
    await refundLimit(`otp-email-${purpose}`, email, perEmail, HOUR);
    throw tooManyRequests(Math.max(ipLimit.retryAfterSec, cooldownSec));
  }

  // Only the newest code works (BR-01.3).
  await OtpChallenge.updateMany(
    { email, purpose, usedAt: null, cancelledAt: null },
    { $set: { cancelledAt: new Date() } },
  );

  const digits = cfg.get('CFG-01');
  const code = randomDigits(digits);
  const validitySec = cfg.get('CFG-02');
  const expiresAt = new Date(Date.now() + validitySec * 1000);
  const challenge = await OtpChallenge.create({
    email,
    purpose,
    codeHash: hashSecret('otp', `${purpose}:${email}:${code}`),
    expiresAt,
    shareLinkId: input.shareLinkId ?? null,
    requestIp: input.ip,
  });

  try {
    await sendEmail(otpEmail({ to: email, code, expiresAt, purpose: input.emailKind ?? 'sign_in' }));
  } catch (error) {
    // AU-07: cancel the code and don't count this attempt toward CFG-05/CFG-06.
    logger.error({ err: error, challengeId: challenge._id }, 'Code email could not be sent');
    await OtpChallenge.updateOne({ _id: challenge._id }, { $set: { cancelledAt: new Date() } });
    await refundLimit(`otp-email-${purpose}`, email, perEmail, HOUR);
    await refundLimit('otp-ip', input.ip, perIp, HOUR);
    throw new AppError({
      status: 503,
      code: 'OTP_EMAIL_FAILED',
      messageId: 'AU-07',
      params: { email },
      cause: error,
    });
  }

  return { email, digits, expiresInMinutes: Math.round(validitySec / 60), resendAfterSec: resendWaitSec };
}

export type VerifyOutcome =
  { ok: true; challengeId: string } | { ok: false; locked: boolean; error: AppError };

/**
 * Step 7 of P-01. Checks the newest code; wrong codes count toward CFG-03. Once the limit is
 * used up, even the right code is refused until a new code is requested after CFG-07 (AC-01.3).
 * The code is marked used in the same write that checks it (BR-01.4).
 */
export async function verifyCode(input: {
  email: string;
  purpose: OtpPurpose;
  code: string;
  shareLinkId?: string | null;
}): Promise<VerifyOutcome> {
  const { email, purpose } = input;
  const maxWrong = cfg.get('CFG-03');
  const cooldownSec = cfg.get('CFG-07');

  const cooldown = await getCooldown(cooldownKey(purpose, email));
  if (cooldown?.reason === 'wrong_codes') {
    return { ok: false, locked: false, error: lockedOut(cooldown.retryAfterSec) };
  }

  const expiredOrUsed = new AppError({
    status: 422,
    code: 'OTP_EXPIRED_OR_USED',
    messageId: 'AU-03',
    field: 'code',
  });
  const now = new Date();
  const challenge = await OtpChallenge.findOne({
    email,
    purpose,
    usedAt: null,
    cancelledAt: null,
    ...(input.shareLinkId ? { shareLinkId: input.shareLinkId } : {}),
  })
    .sort({ createdAt: -1 })
    .lean();
  if (!challenge || challenge.expiresAt <= now) return { ok: false, locked: false, error: expiredOrUsed };

  const lock = async (): Promise<VerifyOutcome> => {
    await OtpChallenge.updateOne({ _id: challenge._id }, { $set: { cancelledAt: new Date() } });
    await setCooldown(cooldownKey(purpose, email), 'wrong_codes', cooldownSec);
    return { ok: false, locked: true, error: lockedOut(cooldownSec) };
  };

  if (challenge.wrongAttempts >= maxWrong) return lock();

  const presented = hashSecret('otp', `${purpose}:${email}:${input.code}`);
  if (!hashesEqual(presented, challenge.codeHash)) {
    const updated = await OtpChallenge.findOneAndUpdate(
      { _id: challenge._id, usedAt: null, cancelledAt: null },
      { $inc: { wrongAttempts: 1 } },
      { returnDocument: 'after' },
    ).lean();
    const attempts = updated?.wrongAttempts ?? maxWrong + 1;
    if (attempts > maxWrong) return lock();
    return {
      ok: false,
      locked: false,
      error: new AppError({
        status: 422,
        code: 'OTP_INCORRECT',
        messageId: 'AU-02',
        field: 'code',
        params: { left: maxWrong - attempts },
      }),
    };
  }

  const used = await OtpChallenge.findOneAndUpdate(
    { _id: challenge._id, usedAt: null, cancelledAt: null, expiresAt: { $gt: now } },
    { $set: { usedAt: now } },
  ).lean();
  if (!used) return { ok: false, locked: false, error: expiredOrUsed };
  return { ok: true, challengeId: challenge._id };
}

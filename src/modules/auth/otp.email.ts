// File: src/modules/auth/otp.email.ts

import type { EmailMessage } from '../../lib/email/index.js';
import { formatIstDateTime } from '../../utils/dates.js';

/**
 * Code email (BR-01.5): the code, its expiry time in IST, and the "ignore" line.
 * No sign-in link, so the email can't be used for phishing-style one-click sign-in.
 */
export function otpEmail(input: {
  to: string;
  code: string;
  expiresAt: Date;
  purpose: 'sign_in' | 'account_deletion';
}): EmailMessage {
  const expiry = formatIstDateTime(input.expiresAt);
  const intro =
    input.purpose === 'account_deletion'
      ? 'Use this code to confirm deleting your Creative Handoff Hub account:'
      : 'Use this code to sign in to Creative Handoff Hub:';
  const subject =
    input.purpose === 'account_deletion'
      ? `${input.code} is your account deletion code`
      : `${input.code} is your Creative Handoff Hub sign-in code`;

  return {
    to: input.to,
    subject,
    text: [
      intro,
      '',
      `    ${input.code}`,
      '',
      `This code expires at ${expiry} IST.`,
      '',
      "If you didn't ask for this, ignore this email.",
    ].join('\n'),
    tag: input.purpose === 'account_deletion' ? 'otp-account-deletion' : 'otp-sign-in',
  };
}

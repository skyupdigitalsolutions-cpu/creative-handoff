// File: src/modules/auth/otp.email.ts

import type { EmailMessage } from '../../lib/email/index.js';
import { formatIstDateTime } from '../../utils/dates.js';

/**
 * Code email (BR-01.5): the code, its expiry time in IST, and the "ignore" line.
 * No sign-in link, so the email can't be used for phishing-style one-click sign-in.
 */
export type OtpEmailKind = 'sign_in' | 'account_deletion' | 'reviewer_verify';

const INTROS: Record<OtpEmailKind, string> = {
  sign_in: 'Use this code to sign in to Creative Handoff Hub:',
  account_deletion: 'Use this code to confirm deleting your Creative Handoff Hub account:',
  // P-35: confirms the reviewer's email before an approval or change request.
  reviewer_verify: 'Use this code to confirm your email on the Creative Handoff Hub review page:',
};
const SUBJECTS: Record<OtpEmailKind, (code: string) => string> = {
  sign_in: (code) => `${code} is your Creative Handoff Hub sign-in code`,
  account_deletion: (code) => `${code} is your account deletion code`,
  reviewer_verify: (code) => `${code} is your review confirmation code`,
};
const TAGS: Record<OtpEmailKind, string> = {
  sign_in: 'otp-sign-in',
  account_deletion: 'otp-account-deletion',
  reviewer_verify: 'otp-reviewer-verify',
};

export function otpEmail(input: {
  to: string;
  code: string;
  expiresAt: Date;
  purpose: OtpEmailKind;
}): EmailMessage {
  const expiry = formatIstDateTime(input.expiresAt);
  const intro = INTROS[input.purpose];
  const subject = SUBJECTS[input.purpose](input.code);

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
    tag: TAGS[input.purpose],
  };
}
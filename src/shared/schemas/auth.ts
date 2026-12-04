// File: src/shared/schemas/auth.ts

import { z } from 'zod';

import { emailField, indianMobileField, otpCodeField, personNameField, revField } from './fields.js';

/** Request bodies for sign-in and account routes (P-01, P-03 to P-06). */

export const OTP_LENGTH = 6; // CFG-01 is release-scope, so it is safe to use in schemas.

export const RequestCodeBody = z.object({ email: emailField });

export const VerifyCodeBody = z.object({
  email: emailField,
  code: otpCodeField(OTP_LENGTH),
});

export const CompleteProfileBody = z.object({
  name: personNameField,
  acceptTerms: z.literal(true, { error: 'AU-09' }),
});

export const UpdateProfileBody = z.object({
  name: personNameField.optional(),
  mobile: indianMobileField.optional(),
  rev: revField,
});

export const DeleteConfirmField = z.literal('DELETE', { error: 'AU-17' });

export const RequestDeletionCodeBody = z.object({ confirm: DeleteConfirmField });

export const ConfirmDeletionBody = z.object({
  confirm: DeleteConfirmField,
  code: otpCodeField(OTP_LENGTH),
});

export const LastWorkspaceBody = z.object({ slug: z.string().min(1).max(80) });

export const SessionIdParams = z.object({ sessionId: z.string().min(1).max(64) });

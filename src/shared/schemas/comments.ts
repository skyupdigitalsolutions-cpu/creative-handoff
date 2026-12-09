// File: src/shared/schemas/comments.ts

import { z } from 'zod';

import { COMMENT_STATUSES, COMMENT_VISIBILITIES } from '../enums/index.js';

import { OTP_LENGTH } from './auth.js';
import { otpCodeField, recordIdField, revField } from './fields.js';

/**
 * Comments (P-34, P-39, P-40) and reviewer email checks (P-35). Text length and the
 * marker rules depend on the file, so the service checks them with the exact messages
 * (CM-01, FD-08, CM-06); the schema only refuses impossible shapes with 400.
 */

const booleanParam = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());

export const CommentsQuery = z.object({
  /** Leave out for the current version. */
  versionId: recordIdField.optional(),
  /** CM-12 "Show resolved". */
  showResolved: booleanParam.optional(),
});

const pinField = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});

export const AddCommentBody = z.object({
  versionId: recordIdField,
  text: z.string({ error: 'CM-01' }).max(20_000),
  pin: pinField.nullable().optional(),
  timeSec: z.number().min(0).max(86_400).nullable().optional(),
  parentId: recordIdField.nullable().optional(),
  /** Team only; guests always post client-visible comments. */
  visibility: z.enum(COMMENT_VISIBILITIES).optional(),
});

export const CommentParams = z.object({ slug: z.string(), commentId: recordIdField });

export const EditCommentBody = z.object({ rev: revField, text: z.string({ error: 'CM-01' }).max(20_000) });

export const DeleteCommentBody = z.object({ rev: revField });

/** BR-39.1: only these three; "closed" or anything else is 400 (AC-39.2). */
export const CommentStatusBody = z.object({
  status: z.enum(COMMENT_STATUSES),
  note: z.string().max(5_000).optional(),
});

// ---------- Guest ----------

export const GuestCommentParams = z.object({ token: z.string().max(200), commentId: recordIdField });

export const GuestAddCommentBody = AddCommentBody.omit({ visibility: true });

export const ReviewerCodeBody = z.object({ code: otpCodeField(OTP_LENGTH) });
// File: src/shared/schemas/review-links.ts

import { z } from 'zod';

import { REVIEW_LINK_TARGETS } from '../enums/index.js';

import { emailField, msg, personNameField, recordIdField, revField } from './fields.js';

/** Request shapes for review links (P-31, P-32) and the guest review page (P-33). */

export const ProjectLinksParams = z.object({ slug: z.string(), projectId: recordIdField });
export const ReviewLinkParams = ProjectLinksParams.extend({ linkId: recordIdField });

/** Link name: 0–80 characters (FF-04, FD-06). */
const linkNameField = z
  .string()
  .trim()
  .max(80, { error: msg('FD-06', { Field: 'Link name', min: 0, max: 80 }) })
  .refine((v) => !/[<>\\/|]/.test(v), { error: msg('FD-30', { Field: 'Link name', chars: '< > \\ / |' }) });

/**
 * "Expires on" (FF-08) as YYYY-MM-DD; the link works until the end of that day (IST).
 * "After today" and "within CFG-46 days" are checked in the service (FD-13, FD-14).
 */
export const expiryDateField = z
  .string({ error: 'FD-12' })
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: 'FD-12' })
  .refine(
    (v) => {
      const [y, m, d] = v.split('-').map(Number) as [number, number, number];
      const date = new Date(Date.UTC(y, m - 1, d));
      return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
    },
    { error: 'FD-12' },
  );

/** FF-10 link password: 6–64 characters, no space at the start or end. */
export const linkPasswordField = z
  .string({ error: 'FD-16' })
  .min(6, { error: 'FD-16' })
  .max(64, { error: 'FD-16' })
  .refine((v) => v === v.trim(), { error: 'FD-16' });

/** 1 to CFG-48 (checked in the service, FD-29); null = unlimited. */
const downloadLimitField = z.number({ error: 'FD-29' }).int({ error: 'FD-29' }).nullable();

export const CreateReviewLinkBody = z.object({
  name: linkNameField.default(''),
  targetType: z.enum(REVIEW_LINK_TARGETS),
  /** Required for "assets" links (RL-01 when empty); ignored for Whole project links. */
  assetIds: z.array(recordIdField).max(1000).default([]),
  /** Default: today + CFG-45 days. */
  expiresOn: expiryDateField.optional(),
  /** Off when missing or empty. */
  password: z.union([linkPasswordField, z.literal('').transform(() => undefined)]).optional(),
  /** Default: the workspace setting (CFG-47). */
  allowDownload: z.boolean().optional(),
  downloadLimit: downloadLimitField.optional(),
  showDetails: z.boolean().default(true),
  useBranding: z.boolean().default(true),
});

export const UpdateReviewLinkBody = z.object({
  rev: revField,
  name: linkNameField.optional(),
  expiresOn: expiryDateField.optional(),
  /** A string sets a new password, null removes it, missing keeps it. */
  password: linkPasswordField.nullable().optional(),
  allowDownload: z.boolean().optional(),
  downloadLimit: downloadLimitField.optional(),
  showDetails: z.boolean().optional(),
  useBranding: z.boolean().optional(),
  addAssetIds: z.array(recordIdField).max(1000).optional(),
  removeAssetIds: z.array(recordIdField).max(1000).optional(),
});

// ---------- Guest (P-33) ----------

/** Link token from the review address. Its format is checked in the service: anything wrong is RV-03 (BR-33.2). */
export const GuestParams = z.object({ token: z.string().max(200) });
export const GuestAssetParams = GuestParams.extend({ assetId: recordIdField });
export const GuestVersionParams = GuestAssetParams.extend({ versionId: recordIdField });
export const GuestAssetQuery = z.object({ versionId: recordIdField.optional() });

export const LinkPasswordBody = z.object({ password: z.string().max(200) });

export const ReviewerIdentityBody = z.object({
  name: personNameField,
  email: emailField,
});
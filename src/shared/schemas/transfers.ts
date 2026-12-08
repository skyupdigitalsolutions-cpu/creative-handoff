// File: src/shared/schemas/transfers.ts

import { z } from 'zod';

import { emailField, longTextField, recordIdField } from './fields.js';

/** Request shapes for Public Quick Transfer (P-48, P-49). */

export const TransferParams = z.object({ transferId: recordIdField });
export const TransferFileParams = TransferParams.extend({ fileId: recordIdField });
/** Download link token: 64 hex characters. Anything else is simply "not available" (TR-11). */
export const LinkParams = z.object({ token: z.string().regex(/^[0-9a-f]{64}$/, { error: 'GEN-07' }) });
export const LinkFileParams = LinkParams.extend({ fileId: recordIdField });

/** P-48 step 2–3. File rules and limits are checked again on the server (FF-11, CFG-59). */
export const StartTransferBody = z.object({
  files: z
    .array(
      z.object({
        name: z.string().trim().min(1, { error: 'GEN-09' }).max(500),
        sizeBytes: z.number().int().min(0),
        lastModified: z.number().int().min(0).optional(),
      }),
    )
    .min(1, { error: 'GEN-09' })
    .max(500),
  senderEmail: z.union([emailField, z.literal('').transform(() => undefined)]).optional(),
  message: longTextField('Message', 500).optional(),
  /** TR-15 checkbox; unticked gives TR-16. */
  consent: z.boolean().default(false),
  /** Token from the Turnstile widget (TR-05 when missing or wrong). */
  humanCheckToken: z.string().max(2048).optional(),
});

export const PartUrlsBody = z.object({
  partNumbers: z.array(z.number().int().min(1).max(10_000)).max(10_000).optional(),
});

export const ReportAbuseBody = z.object({
  details: longTextField('Details', 1000).optional(),
});
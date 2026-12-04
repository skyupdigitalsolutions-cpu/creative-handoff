// File: src/shared/schemas/fields.ts

import { z } from 'zod';

/**
 * Field rules from BPD §2.3 (FF-xx), with message IDs as error text (G-01).
 * Shared with the frontend through OpenAPI, so browser and server validate identically.
 */

/**
 * Message ID with parameters for zod errors, e.g. msg('FD-06', { Field: 'Name', min: 3, max: 50 }).
 * validate.ts unpacks it into { messageId, params } for the field error.
 */
export function msg(id: string, params?: Record<string, string | number>): string {
  return params ? `${id}|${JSON.stringify(params)}` : id;
}

/** Rejects control characters (G-22). Accepts every Indian script. */
const NO_CONTROL_CHARS = /^[^\p{Cc}\p{Cf}]*$/u;

/** FF-01 email: trimmed, lower-cased, 6–254 chars. */
export const emailField = z
  .string({ error: 'FD-01' })
  .trim()
  .min(1, { error: 'FD-01' })
  .max(254, { error: 'FD-02' })
  .pipe(z.email({ error: 'FD-02' }))
  .transform((v) => v.toLowerCase());

/** FF-09 OTP code: exactly CFG-01 digits; spaces from pasting are stripped. */
export const otpCodeField = (length: number) =>
  z
    .string({ error: 'FD-15' })
    .transform((v) => v.replace(/\s+/g, ''))
    .pipe(z.string().regex(new RegExp(`^\\d{${length}}$`), { error: 'FD-15' }));

/** FF-03 person name: 2–60 chars; letters in any script, spaces . ' - */
export const personNameField = z
  .string({ error: 'FD-04' })
  .trim()
  .min(1, { error: 'FD-04' })
  .regex(/^[\p{L}\p{M} .'-]{2,60}$/u, { error: 'FD-05' })
  .refine((v) => NO_CONTROL_CHARS.test(v), { error: 'FD-05' });

/**
 * FF-02 Indian mobile: strips +91 / 91 / 0 and spaces, then 10 digits starting 6–9.
 * Stored as +91XXXXXXXXXX. Empty string or null clears it.
 */
export const indianMobileField = z
  .union([z.string(), z.null()], { error: 'FD-03' })
  .transform((v) => (v === null ? null : v.replace(/[\s-]/g, '')))
  .transform((v) => (v === null || v === '' ? null : v.replace(/^(\+91|91|0)(?=\d{10}$)/, '')))
  .refine((v) => v === null || /^[6-9]\d{9}$/.test(v), { error: 'FD-03' })
  .transform((v) => (v === null ? null : `+91${v}`));

/** Record revision sent back by the browser for edit-conflict checks (G-10). */
export const revField = z.number({ error: 'GEN-09' }).int().min(0);

/** FF-04 short name with length limits, e.g. workspace name 3–50 (P-07). */
export const shortNameField = (label: string, min: number, max: number) =>
  z
    .string({ error: msg('FD-07', { Field: label }) })
    .trim()
    .min(1, { error: msg('FD-07', { Field: label }) })
    .min(min, { error: msg('FD-06', { Field: label, min, max }) })
    .max(max, { error: msg('FD-06', { Field: label, min, max }) })
    .refine((v) => !/[<>\\/|]/.test(v), { error: msg('FD-30', { Field: label, chars: '< > \\ / |' }) })
    .refine((v) => NO_CONTROL_CHARS.test(v), {
      error: msg('FD-30', { Field: label, chars: 'control characters' }),
    });

/** FF-13 colour: # + 6 hex digits, any case; stored upper-case. */
export const colourField = z
  .string({ error: 'FD-22' })
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, { error: 'FD-22' })
  .transform((v) => v.toUpperCase());

/** FF-20 whole number in a range. */
export const wholeNumberField = (min: number, max: number) =>
  z
    .number({ error: msg('FD-29', { min, max }) })
    .int({ error: msg('FD-29', { min, max }) })
    .min(min, { error: msg('FD-29', { min, max }) })
    .max(max, { error: msg('FD-29', { min, max }) });

/** FF-05 long text with a maximum length. */
export const longTextField = (label: string, max: number) =>
  z
    .string()
    .trim()
    .max(max, { error: msg('FD-08', { Field: label, max }) })
    .refine((v) => NO_CONTROL_CHARS.test(v.replace(/[\n\r\t]/g, '')), {
      error: msg('FD-30', { Field: label, chars: 'control characters' }),
    });

/** Record IDs in URLs: prefixed random IDs (G-16). Anything else is simply "not found". */
export const recordIdField = z.string().regex(/^[a-z]{2,6}_[A-Za-z0-9_-]{22}$/, { error: 'GEN-07' });

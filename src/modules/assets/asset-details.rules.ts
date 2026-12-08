// File: src/modules/assets/asset-details.rules.ts

import { cfg } from '../../config/cfg.service.js';
import type { FieldError } from '../../errors/app-error.js';
import {
  AD_FORMATS,
  AD_LANGUAGES,
  AD_PLATFORMS,
  CTA_OPTIONS,
  type AdFormat,
  type AdLanguage,
  type AdPlatform,
  type CtaOption,
} from '../../shared/enums/index.js';
import type { MessageId, MessageParams } from '../../shared/messages/index.js';
import { checkLandingUrl } from '../../shared/utm/index.js';

/**
 * P-25 field rules, written once and used by the Details tab (P-25) and bulk edit (P-26), so
 * both return the same message IDs. Text is stored as typed after trimming (BR-25.1).
 */

export interface DetailsInput {
  name?: string | undefined;
  headline?: string | undefined;
  primaryText?: string | undefined;
  description?: string | undefined;
  cta?: string | null | undefined;
  ctaOther?: string | null | undefined;
  landingUrl?: string | undefined;
  language?: string | null | undefined;
  platforms?: string[] | undefined;
  format?: string | null | undefined;
  tags?: string[] | undefined;
  internalNotes?: string | undefined;
  customFields?: { name: string; value: string }[] | undefined;
  manualMedia?:
    { width?: number | null; height?: number | null; durationSec?: number | null } | null | undefined;
}

export interface DetailsValues {
  name?: string;
  headline?: string;
  primaryText?: string;
  description?: string;
  cta?: CtaOption | null;
  ctaOther?: string | null;
  landingUrl?: string;
  language?: AdLanguage | null;
  platforms?: AdPlatform[];
  format?: AdFormat | null;
  tags?: string[];
  internalNotes?: string;
  customFields?: { name: string; value: string }[];
  manualMedia?: { width: number | null; height: number | null; durationSec: number | null } | null;
}

/** Fields whose change sends an Approved version back to review (BR-25.4). */
export const RESET_FIELDS = [
  'headline',
  'primaryText',
  'description',
  'cta',
  'ctaOther',
  'landingUrl',
] as const;
export const RESET_FIELD_LABELS: Record<(typeof RESET_FIELDS)[number], string> = {
  headline: 'headline',
  primaryText: 'primary text',
  description: 'description',
  cta: 'CTA',
  ctaOther: 'CTA',
  landingUrl: 'landing URL',
};

/** Control characters (G-22); line breaks and tabs are fine in long text. */
const CONTROL = /[\p{Cc}\p{Cf}]/u;
const hasControlExceptLines = (v: string) => [...v].some((ch) => CONTROL.test(ch) && !'\n\r\t'.includes(ch));

export interface CheckResult {
  values: DetailsValues;
  errors: FieldError[];
  warnings: FieldError[];
}

export function checkDetails(input: DetailsInput, options: { mediaEditable: boolean }): CheckResult {
  const values: DetailsValues = {};
  const errors: FieldError[] = [];
  const warnings: FieldError[] = [];
  const err = (field: string, messageId: MessageId, params: MessageParams = {}) =>
    errors.push({ field, messageId, params });

  const text = (
    field: keyof DetailsInput,
    label: string,
    max: number,
    multiline: boolean,
  ): string | undefined => {
    const raw = input[field];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string') {
      err(field, 'GEN-09', { n: 1 });
      return undefined;
    }
    const value = raw.trim();
    if (value.length > max) err(field, 'FD-08', { Field: label, max, count: value.length });
    else if (multiline ? hasControlExceptLines(value) : CONTROL.test(value)) {
      err(field, 'FD-30', { Field: label, chars: 'control characters' });
    }
    return value;
  };

  // Asset name: required, 1–200 (FF-04).
  if (input.name !== undefined) {
    const name = (input.name ?? '').trim();
    if (!name) err('name', 'FD-07', { Field: 'Asset name' });
    else if (name.length > 200) err('name', 'FD-06', { Field: 'Asset name', min: 1, max: 200 });
    else if (/[<>\\/|]/.test(name)) err('name', 'FD-30', { Field: 'Asset name', chars: '< > \\ / |' });
    else if (CONTROL.test(name)) err('name', 'FD-30', { Field: 'Asset name', chars: 'control characters' });
    values.name = name;
  }

  const headline = text('headline', 'Headline', 255, false);
  if (headline !== undefined) values.headline = headline;
  const primaryText = text('primaryText', 'Primary text', 2200, true);
  if (primaryText !== undefined) values.primaryText = primaryText;
  const description = text('description', 'Description', 500, true);
  if (description !== undefined) values.description = description;
  const notes = text('internalNotes', 'Internal notes', 2000, true);
  if (notes !== undefined) values.internalNotes = notes;

  // CTA pick-list; "Other" needs its own text, 1–30 characters.
  if (input.cta !== undefined) {
    const cta = input.cta === '' ? null : input.cta;
    if (cta !== null && !(CTA_OPTIONS as readonly string[]).includes(cta))
      err('cta', 'FD-23', { field: 'CTA' });
    else {
      values.cta = cta as CtaOption | null;
      if (cta === 'Other') {
        const other = (input.ctaOther ?? '').trim();
        if (!other || other.length > 30) err('ctaOther', 'FD-06', { Field: 'CTA text', min: 1, max: 30 });
        values.ctaOther = other;
      } else values.ctaOther = null;
    }
  } else if (input.ctaOther !== undefined) {
    const other = (input.ctaOther ?? '').trim();
    if (other.length > 30) err('ctaOther', 'FD-06', { Field: 'CTA text', min: 1, max: 30 });
    values.ctaOther = other || null;
  }

  // Landing URL (FF-06): FD-09 blocks; http:// only warns (FD-10). Empty clears it.
  if (input.landingUrl !== undefined) {
    const url = (input.landingUrl ?? '').trim();
    if (url) {
      const check = checkLandingUrl(url);
      if (!check.ok) err('landingUrl', 'FD-09');
      else if (check.insecure) warnings.push({ field: 'landingUrl', messageId: 'FD-10', params: {} });
    }
    values.landingUrl = url;
  }

  const pick = <T extends string>(field: 'language' | 'format', list: readonly T[], label: string) => {
    const raw = input[field];
    if (raw === undefined) return;
    const value = raw === '' ? null : raw;
    if (value !== null && !(list as readonly string[]).includes(value)) err(field, 'FD-23', { field: label });
    else (values as Record<string, unknown>)[field] = value;
  };
  pick('language', AD_LANGUAGES, 'language');
  pick('format', AD_FORMATS, 'format');

  if (input.platforms !== undefined) {
    const bad = input.platforms.find((p) => !(AD_PLATFORMS as readonly string[]).includes(p));
    if (bad) err('platforms', 'FD-23', { field: 'platform' });
    else values.platforms = [...new Set(input.platforms)] as AdPlatform[];
  }

  // Tags (FF-15): lower case, spaces → hyphens, 1–30 of a–z 0–9 -; at most CFG-22.
  if (input.tags !== undefined) {
    const names = [
      ...new Set(input.tags.map((t) => t.trim().toLowerCase().replace(/\s+/g, '-')).filter(Boolean)),
    ];
    if (names.some((t) => !/^[a-z0-9-]{1,30}$/.test(t))) err('tags', 'FD-24');
    const max = cfg.get('CFG-22');
    if (names.length > max) err('tags', 'FD-25', { max, items: 'tags' });
    values.tags = names;
  }

  // Custom fields: at most CFG-23; name 1–40, unique per asset (AD-03); value 0–500.
  if (input.customFields !== undefined) {
    const max = cfg.get('CFG-23');
    if (input.customFields.length > max) err('customFields', 'FD-25', { max, items: 'custom fields' });
    const seen = new Set<string>();
    values.customFields = input.customFields.map((f, i) => {
      const name = (f.name ?? '').trim();
      const value = (f.value ?? '').trim();
      if (!name || name.length > 40)
        err(`customFields.${i}.name`, 'FD-06', { Field: 'Field name', min: 1, max: 40 });
      else if (seen.has(name.toLowerCase())) err(`customFields.${i}.name`, 'AD-03');
      seen.add(name.toLowerCase());
      if (value.length > 500)
        err(`customFields.${i}.value`, 'FD-08', { Field: 'Value', max: 500, count: value.length });
      return { name, value };
    });
  }

  // Dimensions and duration: typed only for files with no preview (FF-23).
  if (input.manualMedia !== undefined && options.mediaEditable) {
    if (input.manualMedia === null) values.manualMedia = null;
    else {
      const m = input.manualMedia;
      const whole = (v: number | null | undefined, min: number, max: number, field: string) => {
        if (v === null || v === undefined) return null;
        if (!Number.isInteger(v) || v < min || v > max) err(field, 'FD-29', { min, max });
        return v;
      };
      values.manualMedia = {
        width: whole(m.width, 1, 10_000, 'manualMedia.width'),
        height: whole(m.height, 1, 10_000, 'manualMedia.height'),
        durationSec: whole(m.durationSec, 0, 10_800, 'manualMedia.durationSec'),
      };
    }
  }

  return { values, errors, warnings };
}
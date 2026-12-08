// File: src/modules/assets/utm-check.ts

import type { FieldError } from '../../errors/app-error.js';
import {
  buildFinalUrl,
  checkLandingUrl,
  existingUtmParams,
  normalizeUtmValue,
  UTM_PARAMS,
  utmKey,
  type UtmParam,
  type UtmValues,
} from '../../shared/utm/index.js';
import type { UtmRulesView } from '../utm/index.js';
import { formatOf } from '../utm/index.js';

import { Asset } from './asset.model.js';

/**
 * Checks a set of UTM values against the workspace rules (BR-30.1 to BR-30.5). Used by the
 * UTM tab (P-30) and bulk edit (P-26), so a Block-mode value or a missing required parameter
 * can't be saved by any route (BR-30.5, AC-30.3).
 */

export interface UtmCheck {
  values: UtmValues;
  /** UT-11: what normalising changed, per parameter. */
  adjusted: { param: UtmParam; before: string; after: string }[];
  /** Blocking: FD-31, UT-08, UT-07, UT-05, UT-12. */
  errors: FieldError[];
  /** Not blocking: UT-06 (Warn mode). */
  warnings: FieldError[];
  /** UT-09: utm_* already in the landing URL (empty when none, or when replacing). */
  existingInLandingUrl: string[];
  /** UT-10: another Active asset with the same 5 values (when CFG-43 is on). */
  duplicate: { assetId: string; assetName: string; projectId: string } | null;
  finalUrl: string | null;
}

const LIST_PARAM: Partial<Record<UtmParam, 'sources' | 'mediums'>> = {
  utm_source: 'sources',
  utm_medium: 'mediums',
};

export async function checkUtm(input: {
  workspaceId: string;
  assetId: string | null;
  landingUrl: string;
  values: Partial<UtmValues>;
  rules: UtmRulesView;
  replaceExisting: boolean;
}): Promise<UtmCheck> {
  const format = formatOf(input.rules);
  const values = {} as UtmValues;
  const adjusted: UtmCheck['adjusted'] = [];
  const errors: FieldError[] = [];
  const warnings: FieldError[] = [];

  for (const param of UTM_PARAMS) {
    const raw = (input.values[param] ?? '').trim();
    if (!raw) {
      values[param] = '';
      if (input.rules.required.includes(param))
        errors.push({ field: param, messageId: 'UT-08', params: { param } });
      continue;
    }
    const result = normalizeUtmValue(raw, format);
    if (!result.ok) {
      values[param] = raw;
      errors.push({ field: param, messageId: 'FD-31', params: {} });
      continue;
    }
    values[param] = result.value;
    if (result.value !== raw) adjusted.push({ param, before: raw, after: result.value });

    // Controlled lists for source and medium (UTM-03).
    const list = LIST_PARAM[param];
    if (list && input.rules.listMode !== 'off' && !input.rules[list].includes(result.value)) {
      const name = param.replace('utm_', '');
      if (input.rules.listMode === 'block') {
        errors.push({ field: param, messageId: 'UT-07', params: { value: result.value, param: name } });
      } else {
        warnings.push({ field: param, messageId: 'UT-06', params: { value: result.value, param: name } });
      }
    }
  }

  // UTM-01: a valid landing URL first.
  let finalUrl: string | null = null;
  let existing: string[] = [];
  if (!checkLandingUrl(input.landingUrl).ok) {
    errors.push({ field: 'landingUrl', messageId: 'UT-05', params: {} });
  } else {
    existing = input.replaceExisting ? [] : existingUtmParams(input.landingUrl);
    // Existing tags are replaced by the new values when built (after UT-09 is confirmed).
    const built = buildFinalUrl(input.landingUrl, values, { replaceExisting: true });
    if (built) {
      finalUrl = built.url;
      if (built.tooLong) errors.push({ field: 'finalUrl', messageId: 'UT-12', params: { n: built.length } });
    }
  }

  // BR-30.4: same workspace, another Active asset, same 5 values.
  let duplicate: UtmCheck['duplicate'] = null;
  if (input.rules.duplicateWarning && errors.length === 0) {
    const other = await Asset.findOne({
      workspaceId: input.workspaceId,
      state: 'active',
      utmKey: utmKey(values),
      ...(input.assetId ? { _id: { $ne: input.assetId } } : {}),
    })
      .select({ _id: 1, name: 1, projectId: 1 })
      .lean();
    if (other) duplicate = { assetId: other._id, assetName: other.name, projectId: other.projectId };
  }

  return { values, adjusted, errors, warnings, existingInLandingUrl: existing, duplicate, finalUrl };
}
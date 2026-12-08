// File: src/shared/schemas/utm.ts

import { z } from 'zod';

import { UTM_PARAMS } from '../utm/index.js';

import { recordIdField, revField, shortNameField } from './fields.js';

/** Request shapes for UTM rules (P-29) and the UTM builder (P-30). */

const utmString = z.string().max(500);
const patternsShape = z.object(
  Object.fromEntries(UTM_PARAMS.map((p) => [p, utmString.optional()])) as Record<
    (typeof UTM_PARAMS)[number],
    z.ZodOptional<typeof utmString>
  >,
);
const valuesShape = z.object(
  Object.fromEntries(UTM_PARAMS.map((p) => [p, utmString.default('')])) as Record<
    (typeof UTM_PARAMS)[number],
    z.ZodDefault<typeof utmString>
  >,
);

export const UpdateUtmRulesBody = z.object({
  rev: revField,
  separator: z.enum(['_', '-']).optional(),
  lowerCase: z.boolean().optional(),
  required: z.array(z.enum(UTM_PARAMS)).optional(),
  listMode: z.enum(['off', 'warn', 'block']).optional(),
  duplicateWarning: z.boolean().optional(),
  sources: z.array(z.string().max(200)).max(1000).optional(),
  mediums: z.array(z.string().max(200)).max(1000).optional(),
});

export const UtmTemplateParams = z.object({ slug: z.string(), templateId: recordIdField });

export const CreateUtmTemplateBody = z.object({
  rev: revField,
  name: shortNameField('Template name', 2, 60),
  patterns: patternsShape.default({}),
  isDefault: z.boolean().optional(),
});

export const UpdateUtmTemplateBody = z.object({
  rev: revField,
  name: shortNameField('Template name', 2, 60).optional(),
  patterns: patternsShape.optional(),
  /** true = make this the workspace default ("Set as default"). */
  isDefault: z.literal(true).optional(),
});

export const RevBody = z.object({ rev: revField });

// ---------- P-30 builder ----------

export const UtmBuilderQuery = z.object({ templateId: recordIdField.optional() });

export const UtmValuesBody = z.object({
  values: valuesShape,
  templateId: recordIdField.nullable().optional(),
  /** UT-09: the user chose Replace for UTM tags already in the landing URL. */
  replaceExisting: z.boolean().default(false),
  /** UT-10: the user chose Save anyway for a duplicate combination. */
  confirmDuplicate: z.boolean().default(false),
});

export const SaveUtmBody = UtmValuesBody.extend({ rev: revField });
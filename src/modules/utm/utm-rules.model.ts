// File: src/modules/utm/utm-rules.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { revisionPlugin } from '../../database/plugins/revision.plugin.js';
import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';

/**
 * Workspace UTM rules and templates (P-29). One document per workspace, created with the
 * defaults (CFG-39 to CFG-44) the first time it is read. Saved with rev (G-10).
 */
const PatternSchema = new Schema(
  {
    utm_source: { type: String, default: '' },
    utm_medium: { type: String, default: '' },
    utm_campaign: { type: String, default: '' },
    utm_content: { type: String, default: '' },
    utm_term: { type: String, default: '' },
  },
  { _id: false },
);

const TemplateSchema = new Schema(
  {
    _id: idField('utt'),
    name: { type: String, required: true },
    nameKey: { type: String, required: true },
    patterns: { type: PatternSchema, default: () => ({}) },
    isDefault: { type: Boolean, default: false },
  },
  { _id: false },
);

const UtmRulesSchema = new Schema(
  {
    _id: idField('utr'),
    workspaceId: { type: String, required: true, immutable: true },
    /** CFG-39 */
    separator: { type: String, enum: ['_', '-'], default: '_' },
    /** CFG-40 */
    lowerCase: { type: Boolean, default: true },
    /** CFG-41: utm_source is always required. */
    required: { type: [{ type: String }], default: [] },
    /** CFG-42 */
    listMode: { type: String, enum: ['off', 'warn', 'block'], default: 'warn' },
    /** CFG-43 */
    duplicateWarning: { type: Boolean, default: true },
    sources: { type: [{ type: String }], default: [] },
    mediums: { type: [{ type: String }], default: [] },
    templates: { type: [TemplateSchema], default: [] },
  },
  { ...baseSchemaOptions, collection: 'utmRules' },
);

UtmRulesSchema.plugin(tenantPlugin, { index: false });
UtmRulesSchema.plugin(revisionPlugin);
UtmRulesSchema.index({ workspaceId: 1 }, { unique: true });

export type UtmTemplateDoc = InferSchemaType<typeof TemplateSchema> & { _id: string };
export type UtmRulesDoc = Omit<InferSchemaType<typeof UtmRulesSchema>, 'templates'> & {
  _id: string;
  rev?: number;
  templates: UtmTemplateDoc[];
};

export const UtmRules = model('UtmRules', UtmRulesSchema);
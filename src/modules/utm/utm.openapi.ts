// File: src/modules/utm/utm.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import {
  CreateUtmTemplateBody,
  RevBody,
  UpdateUtmRulesBody,
  UpdateUtmTemplateBody,
} from '../../shared/schemas/utm.js';
import { UTM_PARAMS } from '../../shared/utm/index.js';
import { bearerAuth } from '../workspaces/workspace-context.openapi.js';

const security = [{ [bearerAuth.name]: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const tags = ['UTM rules'];
const slug = z.object({ slug: z.string() });
const templateParams = slug.extend({ templateId: z.string() });
const Values = z.object(
  Object.fromEntries(UTM_PARAMS.map((p) => [p, z.string()])) as Record<
    (typeof UTM_PARAMS)[number],
    z.ZodString
  >,
);

export const UtmRulesSchema = registry.register(
  'UtmRules',
  z.object({
    separator: z.enum(['_', '-']),
    lowerCase: z.boolean(),
    required: z.array(z.enum(UTM_PARAMS)),
    listMode: z.enum(['off', 'warn', 'block']),
    duplicateWarning: z.boolean(),
    sources: z.array(z.string()),
    mediums: z.array(z.string()),
    templates: z.array(
      z.object({ id: z.string(), name: z.string(), patterns: Values, isDefault: z.boolean() }),
    ),
    limits: z.object({ maxListValues: z.number().int(), maxTemplates: z.number().int() }),
    rev: z.number().int(),
  }),
);
const Saved = z.object({ rules: UtmRulesSchema, messageId: z.string(), message: z.string() });
const forbidden = { ...errorResponses[403], description: 'GEN-03: Owner and Admin only (AC-29.1)' };

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/utm-rules',
  tags,
  summary: 'Settings → UTM rules (P-29). Created with the defaults (CFG-39 to CFG-44) on first use.',
  security,
  request: { params: slug },
  responses: { 200: { description: 'Rules', ...json(z.object({ rules: UtmRulesSchema })) }, 403: forbidden },
});

registry.registerPath({
  method: 'put',
  path: '/w/{slug}/utm-rules',
  tags,
  summary:
    'Format, required parameters, controlled lists and mode, duplicate warning. Stored asset values are not rewritten (BR-29.1).',
  security,
  request: { params: slug, body: json(UpdateUtmRulesBody) },
  responses: {
    200: { description: 'GEN-11', ...json(Saved) },
    400: { ...errorResponses[400], description: 'FD-31, UT-03, FD-25 (per list value)' },
    403: forbidden,
    409: { ...errorResponses[409], description: 'GEN-05 changed meanwhile' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/utm-rules/templates',
  tags,
  summary:
    'New template. Patterns use {project} {client} {asset_name} {platform} {format} {language} {yyyymm}.',
  security,
  request: { params: slug, body: json(CreateUtmTemplateBody) },
  responses: {
    201: { description: 'GEN-11', ...json(Saved) },
    400: { ...errorResponses[400], description: 'UT-01 unknown placeholder; FD-31; FD-28; FD-25' },
    403: forbidden,
    409: errorResponses[409],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/w/{slug}/utm-rules/templates/{templateId}',
  tags,
  summary: 'Edit a template, or set it as the default (isDefault: true).',
  security,
  request: { params: templateParams, body: json(UpdateUtmTemplateBody) },
  responses: {
    200: { description: 'GEN-11', ...json(Saved) },
    400: errorResponses[400],
    403: forbidden,
    404: errorResponses[404],
    409: errorResponses[409],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/w/{slug}/utm-rules/templates/{templateId}',
  tags,
  summary: 'Delete a template (assets that used it keep their values, BR-29.2). Body: { rev }.',
  security,
  request: { params: templateParams, body: json(RevBody) },
  responses: {
    200: { description: 'GEN-11', ...json(Saved) },
    403: forbidden,
    404: errorResponses[404],
    409: errorResponses[409],
  },
});
// File: src/modules/utm/utm.controller.ts

import type { Request } from 'express';

import { notFound } from '../../errors/http-errors.js';
import { validated } from '../../middleware/validate.js';
import { formatMessage } from '../../shared/messages/index.js';
import {
  CreateUtmTemplateBody,
  RevBody,
  UpdateUtmRulesBody,
  UpdateUtmTemplateBody,
  UtmTemplateParams,
} from '../../shared/schemas/utm.js';
import { actorFromRequest } from '../audit/audit.service.js';

import {
  createUtmTemplate,
  deleteUtmTemplate,
  getUtmRules,
  updateUtmRules,
  updateUtmTemplate,
} from './utm-rules.service.js';

function ctx(req: Request) {
  if (!req.workspace) throw notFound('WORKSPACE_NOT_FOUND');
  return { workspaceId: req.workspace.id, actor: actorFromRequest(req) };
}

const saved = { messageId: 'GEN-11', message: formatMessage('GEN-11') };

/** GET /w/:slug/utm-rules — Settings → UTM rules (Owner, Admin; AC-29.1). */
export const getRulesHandler = validated({}, async (_input, req, res) => {
  res.json({ rules: await getUtmRules(ctx(req).workspaceId) });
});

/** PUT /w/:slug/utm-rules — format, required parameters, lists, duplicate warning. */
export const updateRulesHandler = validated({ body: UpdateUtmRulesBody }, async ({ body }, req, res) => {
  res.json({ rules: await updateUtmRules({ ...ctx(req), ...body }), ...saved });
});

/** POST /w/:slug/utm-rules/templates */
export const createTemplateHandler = validated(
  { body: CreateUtmTemplateBody },
  async ({ body }, req, res) => {
    res.status(201).json({ rules: await createUtmTemplate({ ...ctx(req), ...body }), ...saved });
  },
);

/** PATCH /w/:slug/utm-rules/templates/:templateId — edit, or "Set as default". */
export const updateTemplateHandler = validated(
  { params: UtmTemplateParams, body: UpdateUtmTemplateBody },
  async ({ params, body }, req, res) => {
    res.json({
      rules: await updateUtmTemplate({ ...ctx(req), ...body, templateId: params.templateId }),
      ...saved,
    });
  },
);

/** DELETE /w/:slug/utm-rules/templates/:templateId — body { rev }. */
export const deleteTemplateHandler = validated(
  { params: UtmTemplateParams, body: RevBody },
  async ({ params, body }, req, res) => {
    res.json({
      rules: await deleteUtmTemplate({ ...ctx(req), rev: body.rev, templateId: params.templateId }),
      ...saved,
    });
  },
);
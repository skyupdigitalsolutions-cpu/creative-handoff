// File: src/modules/workspaces/workspace.controller.ts

import type { RequestHandler } from 'express';

import { notFound, unauthorized } from '../../errors/http-errors.js';
import { validated } from '../../middleware/validate.js';
import { formatMessage } from '../../shared/messages/index.js';
import { CreateWorkspaceBody, UpdateWorkspaceSettingsBody } from '../../shared/schemas/workspaces.js';
import { actorFromRequest } from '../audit/audit.service.js';

import { createWorkspace, getWorkspaceSettings, updateWorkspaceSettings } from './workspace.service.js';

/** POST /workspaces — P-07. */
export const createWorkspaceHandler = validated({ body: CreateWorkspaceBody }, async ({ body }, req, res) => {
  if (!req.auth) throw unauthorized();
  const workspace = await createWorkspace({
    userId: req.auth.userId,
    name: body.name,
    brandColour: body.brandColour,
    actor: actorFromRequest(req),
  });
  res.status(201).json({
    workspace,
    messageId: 'WS-03',
    message: formatMessage('WS-03', { name: workspace.name }),
  });
});

/** GET /w/:slug/settings — P-08 (Owner, Admin). */
export const getSettingsHandler: RequestHandler = async (req, res) => {
  if (!req.workspace) throw notFound('WORKSPACE_NOT_FOUND');
  const settings = await getWorkspaceSettings(req.workspace.id);
  res.json({ ...settings, brandingNotice: brandingNotice(settings.brandingActive) });
};

/** PATCH /w/:slug/settings — P-08 with the rev check. */
export const updateSettingsHandler = validated(
  { body: UpdateWorkspaceSettingsBody },
  async ({ body }, req, res) => {
    if (!req.workspace) throw notFound('WORKSPACE_NOT_FOUND');
    const settings = await updateWorkspaceSettings({
      workspaceId: req.workspace.id,
      rev: body.rev,
      name: body.name,
      brandColour: body.brandColour,
      reviewDefaults: body.reviewDefaults,
      actor: actorFromRequest(req),
    });
    res.json({
      ...settings,
      brandingNotice: brandingNotice(settings.brandingActive),
      messageId: 'GEN-11',
      message: formatMessage('GEN-11'),
    });
  },
);

/** WS-05 info note under the logo on the Free plan. */
function brandingNotice(active: boolean) {
  return active ? null : { messageId: 'WS-05', message: formatMessage('WS-05') };
}

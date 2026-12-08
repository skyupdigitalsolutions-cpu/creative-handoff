// File: src/modules/workspaces/workspace.controller.ts

import type { Request, RequestHandler } from 'express';

import { notFound, unauthorized } from '../../errors/http-errors.js';
import { validated } from '../../middleware/validate.js';
import { formatMessage } from '../../shared/messages/index.js';
import { CreateWorkspaceBody, UpdateWorkspaceSettingsBody } from '../../shared/schemas/workspaces.js';
import { actorFromRequest } from '../audit/audit.service.js';

import { removeWorkspaceLogo, setWorkspaceLogo, withLogoUrl } from './workspace-logo.service.js';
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
  const settings = await withLogoUrl(await getWorkspaceSettings(req.workspace.id));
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
      ...(await withLogoUrl(settings)),
      brandingNotice: brandingNotice(settings.brandingActive),
      messageId: 'GEN-11',
      message: formatMessage('GEN-11'),
    });
  },
);

function settingsResponse(settings: Awaited<ReturnType<typeof withLogoUrl>>) {
  return {
    ...settings,
    brandingNotice: brandingNotice(settings.brandingActive),
    messageId: 'GEN-11',
    message: formatMessage('GEN-11'),
  };
}

function workspaceId(req: Request): string {
  if (!req.workspace) throw notFound('WORKSPACE_NOT_FOUND');
  return req.workspace.id;
}

/**
 * PUT /w/:slug/settings/logo — P-08 step 3. Body: the image bytes (Content-Type image/png,
 * image/jpeg or image/webp). The server checks the content itself (FF-12).
 */
export const uploadLogoHandler: RequestHandler = async (req, res) => {
  const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const settings = await setWorkspaceLogo({
    workspaceId: workspaceId(req),
    bytes,
    actor: actorFromRequest(req),
  });
  res.json(settingsResponse(settings));
};

/** DELETE /w/:slug/settings/logo — "Remove logo" (P-08 step 3). */
export const removeLogoHandler: RequestHandler = async (req, res) => {
  const settings = await removeWorkspaceLogo({ workspaceId: workspaceId(req), actor: actorFromRequest(req) });
  res.json(settingsResponse(settings));
};

/** WS-05 info note under the logo on the Free plan. */
function brandingNotice(active: boolean) {
  return active ? null : { messageId: 'WS-05', message: formatMessage('WS-05') };
}
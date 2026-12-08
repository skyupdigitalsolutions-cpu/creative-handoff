// File: src/modules/workspaces/workspace-logo.service.ts

import sharp from 'sharp';

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { notFound } from '../../errors/http-errors.js';
import { deleteObject, presignGetObject, putObject } from '../../lib/storage/index.js';
import { formatBytes } from '../../utils/bytes.js';
import { newToken } from '../../utils/id.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';

import { Workspace } from './workspace.model.js';
import { getWorkspaceSettings, type WorkspaceSettingsView } from './workspace.service.js';

/**
 * Workspace logo (P-08 step 3, FF-12). The browser sends the image bytes; the server checks
 * them itself: PNG, JPG or WebP by content (never SVG), at most CFG-16, at least 64 × 64.
 * The logo saves immediately and returns the new rev, so the settings form keeps working.
 */

const FORMATS: Record<string, { ext: string; contentType: string }> = {
  png: { ext: 'png', contentType: 'image/png' },
  jpeg: { ext: 'jpg', contentType: 'image/jpeg' },
  webp: { ext: 'webp', contentType: 'image/webp' },
};
const MIN_PX = 64;

const invalidLogo = () =>
  new AppError({
    status: 400,
    code: 'VALIDATION_FAILED',
    messageId: 'GEN-09',
    params: { n: 1 },
    fields: [{ field: 'logo', messageId: 'FD-21', params: { max: formatBytes(cfg.get('CFG-16')) } }],
  });

export interface SettingsWithLogo extends WorkspaceSettingsView {
  /** Short-lived address of the logo (CFG-31), or null. */
  logoUrl: string | null;
}

export async function withLogoUrl(settings: WorkspaceSettingsView): Promise<SettingsWithLogo> {
  const ttl = cfg.get('CFG-31').downloadSec;
  return { ...settings, logoUrl: settings.logoKey ? await presignGetObject(settings.logoKey, ttl) : null };
}

async function saveLogoKey(
  workspaceId: string,
  logoKey: string | null,
  actor: AuditActor,
): Promise<{ previous: string | null }> {
  return withTransaction(async (session) => {
    const before = await Workspace.findOneAndUpdate(
      { _id: workspaceId },
      { $set: { logoKey } },
      { returnDocument: 'before', session },
    ).lean();
    if (!before) throw notFound('WORKSPACE_NOT_FOUND');
    const previous = before.logoKey ?? null;
    if (previous !== logoKey) {
      await recordAudit(
        actor,
        {
          action: 'WORKSPACE_SETTINGS_CHANGED',
          workspaceId,
          entityType: 'workspace',
          entityId: workspaceId,
          metadata: { changes: { logo: { from: previous ? 'set' : null, to: logoKey ? 'set' : null } } },
        },
        session,
      );
    }
    return { previous };
  });
}

export async function setWorkspaceLogo(input: {
  workspaceId: string;
  bytes: Buffer;
  actor: AuditActor;
}): Promise<SettingsWithLogo> {
  if (input.bytes.length === 0 || input.bytes.length > cfg.get('CFG-16')) throw invalidLogo();

  let format: { ext: string; contentType: string } | undefined;
  try {
    const meta = await sharp(input.bytes).metadata();
    format = meta.format ? FORMATS[meta.format] : undefined;
    if (!format || (meta.width ?? 0) < MIN_PX || (meta.height ?? 0) < MIN_PX) throw invalidLogo();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalidLogo(); // not an image sharp can read
  }

  // A new key each time, so browsers and review pages never show a cached old logo.
  const key = `ws/${input.workspaceId}/branding/logo-${newToken(12)}.${format.ext}`;
  await putObject(key, input.bytes, format.contentType);
  const { previous } = await saveLogoKey(input.workspaceId, key, input.actor);
  if (previous && previous !== key) await deleteObject(previous);
  return withLogoUrl(await getWorkspaceSettings(input.workspaceId));
}

export async function removeWorkspaceLogo(input: {
  workspaceId: string;
  actor: AuditActor;
}): Promise<SettingsWithLogo> {
  const { previous } = await saveLogoKey(input.workspaceId, null, input.actor);
  if (previous) await deleteObject(previous);
  return withLogoUrl(await getWorkspaceSettings(input.workspaceId));
}
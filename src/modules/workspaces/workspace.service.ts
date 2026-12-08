// File: src/modules/workspaces/workspace.service.ts

import type { ClientSession } from 'mongoose';

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { notFound, revisionConflict } from '../../errors/http-errors.js';
import type { PlanCode, WorkspaceState } from '../../shared/enums/index.js';
import { DEFAULT_BRAND_COLOUR } from '../../shared/schemas/workspaces.js';
import { formatIstDateTime } from '../../utils/dates.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { addOwnerMembership } from '../members/membership.service.js';
import { setLastWorkspaceId } from '../users/user.service.js';

import { Workspace } from './workspace.model.js';

/** Workspace lookups and changes (P-04, P-07, P-08). Other modules use this, never the model. */

export interface WorkspaceSummary {
  id: string;
  slug: string;
  name: string;
  logoKey: string | null;
  state: WorkspaceState;
}

interface WorkspaceRow {
  _id: string;
  slug: string;
  name: string;
  logoKey?: string | null;
  state: WorkspaceState;
}

const toSummary = (w: WorkspaceRow): WorkspaceSummary => ({
  id: w._id,
  slug: w.slug,
  name: w.name,
  logoKey: w.logoKey ?? null,
  state: w.state,
});

/** Workspaces a user can open (Active or Suspended, P-04 step 1), sorted by name. */
export async function findOpenableWorkspaces(ids: string[]): Promise<WorkspaceSummary[]> {
  if (ids.length === 0) return [];
  const rows = await Workspace.find({ _id: { $in: ids }, state: { $in: ['active', 'suspended'] } })
    .sort({ name: 1 })
    .lean();
  return rows.map(toSummary);
}

export async function findOpenableWorkspaceBySlug(slug: string): Promise<WorkspaceSummary | null> {
  const row = await Workspace.findOne({ slug, state: { $in: ['active', 'suspended'] } }).lean();
  return row ? toSummary(row) : null;
}

export async function findWorkspaceName(id: string): Promise<string | null> {
  const row = await Workspace.findById(id).select({ name: 1 }).lean();
  return row?.name ?? null;
}

export interface WorkspaceBrief extends WorkspaceSummary {
  planCode: PlanCode;
  ownerUserId: string;
}

export async function findWorkspaceBrief(id: string): Promise<WorkspaceBrief | null> {
  const row = await Workspace.findById(id).lean();
  return row ? { ...toSummary(row), planCode: row.planCode, ownerUserId: row.ownerUserId } : null;
}

/** Workspaces a user owns (every state; deleted workspaces are purged). Used for CFG-12. */
export async function countWorkspacesOwnedBy(userId: string): Promise<number> {
  return Workspace.countDocuments({ ownerUserId: userId });
}

// ---------------------------------------------------------------------------------------------
// P-07 Create a workspace
// ---------------------------------------------------------------------------------------------

/** "Diwali Studio!" → "diwali-studio-k7f2". Never reused: the random suffix plus a unique index. */
function makeSlug(name: string): string {
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/g, '') || 'workspace';
  const suffix = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  return `${base}-${suffix}`;
}

const CASE_INSENSITIVE = { locale: 'en', strength: 2 } as const;

async function assertNameFreeForOwner(ownerUserId: string, name: string, exceptId?: string): Promise<void> {
  const clash = await Workspace.findOne({
    ownerUserId,
    name,
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  })
    .collation(CASE_INSENSITIVE)
    .select({ _id: 1 })
    .lean();
  if (clash) {
    throw new AppError({
      status: 409,
      code: 'WORKSPACE_NAME_TAKEN',
      messageId: 'FD-28',
      field: 'name',
      params: { item: 'workspace', value: name },
    });
  }
}

function defaultSettings(): Record<string, unknown> {
  return {
    'CFG-45': cfg.get('CFG-45'),
    'CFG-47': cfg.get('CFG-47'),
    'CFG-52': cfg.get('CFG-52'),
    'CFG-55': cfg.get('CFG-55'),
    utmLists: cfg.get('CFG-44'),
  };
}

export async function createWorkspace(input: {
  userId: string;
  name: string;
  brandColour?: string | undefined;
  actor: AuditActor;
}): Promise<WorkspaceSummary> {
  const max = cfg.get('CFG-12');
  if ((await countWorkspacesOwnedBy(input.userId)) >= max) {
    throw new AppError({ status: 409, code: 'WORKSPACE_LIMIT_REACHED', messageId: 'WS-01', params: { max } });
  }
  await assertNameFreeForOwner(input.userId, input.name);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await withTransaction(async (session) => {
        const [created] = await Workspace.create(
          [
            {
              name: input.name,
              slug: makeSlug(input.name),
              brandColour: input.brandColour ?? DEFAULT_BRAND_COLOUR,
              ownerUserId: input.userId,
              planCode: 'free',
              state: 'active',
              settings: defaultSettings(),
              createdBy: input.userId,
            },
          ],
          { session },
        );
        if (!created) throw new Error('Workspace was not created');
        await addOwnerMembership(created._id, input.userId, session);
        await setLastWorkspaceId(input.userId, created._id, session);
        await recordAudit(
          input.actor,
          {
            action: 'WORKSPACE_CREATED',
            workspaceId: created._id,
            entityType: 'workspace',
            entityId: created._id,
            metadata: { name: created.name, slug: created.slug },
          },
          session,
        );
        return toSummary(created);
      });
    } catch (error) {
      const duplicateSlug =
        (error as { code?: number }).code === 11000 &&
        JSON.stringify((error as { keyPattern?: unknown }).keyPattern ?? {}).includes('slug');
      if (!duplicateSlug) throw error;
    }
  }
  throw new Error('Could not create a unique workspace slug');
}

// ---------------------------------------------------------------------------------------------
// P-08 Settings and branding
// ---------------------------------------------------------------------------------------------

export interface ReviewDefaults {
  defaultLinkExpiryDays: number;
  downloadsAllowedByDefault: boolean;
  reviewersSeeOlderVersions: boolean;
  autoTaskOnChangesRequested: boolean;
}

export interface WorkspaceSettingsView {
  id: string;
  slug: string;
  name: string;
  brandColour: string | null;
  logoKey: string | null;
  planCode: PlanCode;
  rev: number;
  /** Branding shows on review pages only on Pro and Agency (WS-05). */
  brandingActive: boolean;
  reviewDefaults: ReviewDefaults;
  limits: { maxLinkExpiryDays: number };
}

type SettingsRow = {
  _id: string;
  slug: string;
  name: string;
  brandColour?: string | null;
  logoKey?: string | null;
  planCode: PlanCode;
  rev?: number;
  settings?: unknown;
};

function toSettingsView(w: SettingsRow): WorkspaceSettingsView {
  const settings = (w.settings ?? {}) as Record<string, unknown>;
  return {
    id: w._id,
    slug: w.slug,
    name: w.name,
    brandColour: w.brandColour ?? null,
    logoKey: w.logoKey ?? null,
    planCode: w.planCode,
    rev: w.rev ?? 0,
    brandingActive: cfg.get('CFG-60')[w.planCode].branding,
    reviewDefaults: {
      defaultLinkExpiryDays: cfg.getForWorkspace('CFG-45', settings),
      downloadsAllowedByDefault: cfg.getForWorkspace('CFG-47', settings),
      reviewersSeeOlderVersions: cfg.getForWorkspace('CFG-52', settings),
      autoTaskOnChangesRequested: cfg.getForWorkspace('CFG-55', settings),
    },
    limits: { maxLinkExpiryDays: cfg.get('CFG-46') },
  };
}

export async function getWorkspaceSettings(workspaceId: string): Promise<WorkspaceSettingsView> {
  const row = await Workspace.findById(workspaceId).lean();
  if (!row) throw notFound('WORKSPACE_NOT_FOUND');
  return toSettingsView(row);
}

export async function updateWorkspaceSettings(input: {
  workspaceId: string;
  rev: number;
  name?: string | undefined;
  brandColour?: string | null | undefined;
  reviewDefaults?: Partial<ReviewDefaults> | undefined;
  actor: AuditActor;
}): Promise<WorkspaceSettingsView> {
  const current = await Workspace.findById(input.workspaceId).lean();
  if (!current) throw notFound('WORKSPACE_NOT_FOUND');

  const $set: Record<string, unknown> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const track = (key: string, from: unknown, to: unknown) => {
    if (to !== undefined && to !== from) changes[key] = { from, to };
  };

  if (input.name !== undefined && input.name !== current.name) {
    await assertNameFreeForOwner(current.ownerUserId, input.name, current._id);
    $set.name = input.name;
    track('name', current.name, input.name);
  }
  if (input.brandColour !== undefined) {
    $set.brandColour = input.brandColour;
    track('brandColour', current.brandColour ?? null, input.brandColour);
  }

  const view = toSettingsView(current);
  const defaults = input.reviewDefaults ?? {};
  if (defaults.defaultLinkExpiryDays !== undefined) {
    const max = cfg.get('CFG-46');
    const days = defaults.defaultLinkExpiryDays;
    if (!Number.isInteger(days) || days < 1 || days > max) {
      throw new AppError({
        status: 400,
        code: 'VALIDATION_FAILED',
        messageId: 'GEN-09',
        params: { n: 1 },
        fields: [
          { field: 'reviewDefaults.defaultLinkExpiryDays', messageId: 'FD-29', params: { min: 1, max } },
        ],
      });
    }
    $set['settings.CFG-45'] = days;
    track('defaultLinkExpiryDays', view.reviewDefaults.defaultLinkExpiryDays, days);
  }
  const flags: [keyof ReviewDefaults, string][] = [
    ['downloadsAllowedByDefault', 'CFG-47'],
    ['reviewersSeeOlderVersions', 'CFG-52'],
    ['autoTaskOnChangesRequested', 'CFG-55'],
  ];
  for (const [field, key] of flags) {
    const value = defaults[field];
    if (value !== undefined) {
      $set[`settings.${key}`] = value;
      track(field, view.reviewDefaults[field], value);
    }
  }

  return withTransaction(async (session: ClientSession) => {
    const updated = await Workspace.findOneAndUpdate(
      { _id: input.workspaceId, rev: input.rev },
      { $set },
      { returnDocument: 'after', runValidators: true, session },
    ).lean();
    if (!updated) {
      throw revisionConflict({ name: 'Someone', time: formatIstDateTime(current.updatedAt) });
    }
    if (Object.keys(changes).length > 0) {
      await recordAudit(
        input.actor,
        {
          action: 'WORKSPACE_SETTINGS_CHANGED',
          workspaceId: input.workspaceId,
          entityType: 'workspace',
          entityId: input.workspaceId,
          metadata: { changes },
        },
        session,
      );
    }
    return toSettingsView(updated);
  });
}

/** P-14 step 4: moves ownerUserId only if it is still the expected owner (one Owner at a time). */
export async function swapWorkspaceOwner(
  workspaceId: string,
  fromUserId: string,
  toUserId: string,
  session: ClientSession,
): Promise<boolean> {
  const result = await Workspace.updateOne(
    { _id: workspaceId, ownerUserId: fromUserId },
    { $set: { ownerUserId: toUserId } },
    { session },
  );
  return result.modifiedCount === 1;
}

// ---------------------------------------------------------------------------------------------
// Storage quota (BR-21.1): used + reserved + new file must fit the plan
// ---------------------------------------------------------------------------------------------

export interface StorageUsage {
  usedBytes: number;
  reservedBytes: number;
  limitBytes: number;
}

export async function getStorageUsage(workspaceId: string, planCode: PlanCode): Promise<StorageUsage> {
  const row = await Workspace.findById(workspaceId)
    .select({ storageUsedBytes: 1, storageReservedBytes: 1 })
    .lean();
  return {
    usedBytes: row?.storageUsedBytes ?? 0,
    reservedBytes: row?.storageReservedBytes ?? 0,
    limitBytes: cfg.get('CFG-60')[planCode].maxStorageBytes,
  };
}

/**
 * Reserves `bytes` in one atomic update that only succeeds if it still fits, so two browsers
 * uploading at once can't overshoot the plan (AC-21.3).
 */
export async function reserveStorage(
  workspaceId: string,
  bytes: number,
  limitBytes: number,
): Promise<boolean> {
  const result = await Workspace.updateOne(
    {
      _id: workspaceId,
      $expr: { $lte: [{ $add: ['$storageUsedBytes', '$storageReservedBytes', bytes] }, limitBytes] },
    },
    { $inc: { storageReservedBytes: bytes } },
  );
  return result.modifiedCount === 1;
}

export async function releaseStorage(
  workspaceId: string,
  bytes: number,
  session?: ClientSession,
): Promise<void> {
  await Workspace.updateOne(
    { _id: workspaceId },
    { $inc: { storageReservedBytes: -bytes } },
    session ? { session } : {},
  );
}

/** Adds (or with a negative value, frees) used storage: previews made, files blocked or purged. */
export async function adjustStorageUsed(
  workspaceId: string,
  deltaBytes: number,
  session?: ClientSession,
): Promise<void> {
  if (deltaBytes === 0) return;
  await Workspace.updateOne(
    { _id: workspaceId },
    { $inc: { storageUsedBytes: deltaBytes } },
    session ? { session } : {},
  );
}

/** On completion the reservation becomes used storage (P-21 step 8). */
export async function commitStorage(
  workspaceId: string,
  bytes: number,
  session: ClientSession,
): Promise<StorageUsage & { planCode: PlanCode }> {
  const row = await Workspace.findOneAndUpdate(
    { _id: workspaceId },
    { $inc: { storageReservedBytes: -bytes, storageUsedBytes: bytes } },
    { returnDocument: 'after', session },
  ).lean();
  if (!row) throw notFound('WORKSPACE_NOT_FOUND');
  return {
    usedBytes: row.storageUsedBytes,
    reservedBytes: row.storageReservedBytes,
    limitBytes: cfg.get('CFG-60')[row.planCode].maxStorageBytes,
    planCode: row.planCode,
  };
}

/** What guest review pages need about a workspace (P-33 step 1 and step 4). */
export interface WorkspaceForReview {
  id: string;
  name: string;
  state: WorkspaceState;
  planCode: PlanCode;
  logoKey: string | null;
  brandColour: string | null;
  settings: Record<string, unknown>;
}

export async function findWorkspaceForReview(id: string): Promise<WorkspaceForReview | null> {
  const row = await Workspace.findById(id)
    .select({ name: 1, state: 1, planCode: 1, logoKey: 1, brandColour: 1, settings: 1 })
    .lean();
  return row
    ? {
        id: row._id,
        name: row.name,
        state: row.state,
        planCode: row.planCode,
        logoKey: row.logoKey ?? null,
        brandColour: row.brandColour ?? null,
        settings: (row.settings ?? {}) as Record<string, unknown>,
      }
    : null;
}
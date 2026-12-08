// File: src/modules/projects/project.service.ts

import type { ClientSession } from 'mongoose';

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { forbidden, notFound, revisionConflict } from '../../errors/http-errors.js';
import { logger } from '../../lib/logger.js';
import type { PermissionScope } from '../../permissions/matrix.js';
import type { ProjectState, WorkStatus } from '../../shared/enums/index.js';
import { formatIstDate, formatIstDateTime } from '../../utils/dates.js';
import { containsRegex, decodeCursor, encodeCursor, pageSize, type Page } from '../../utils/pagination.js';
import { countActiveAssetsByProject } from '../assets/asset.service.js';
import { pauseProjectLinks, resumeProjectLinks } from '../review-links/review-link-state.service.js';
import { recordAudit, systemActor, type AuditActor } from '../audit/audit.service.js';
import { displayName, findUsersByIds } from '../users/user.service.js';

import { nameKeyOf, Project, type ProjectDoc } from './project.model.js';

/**
 * Projects (P-16 to P-20). Other modules use `requireReadableProject` / `requireWritableProject`
 * so every write in an archived project is refused with PR-02 (BR-19.1) and every API treats a
 * trashed project as not found (BR-20.1).
 *
 * Review links are paused on archive/trash and resumed on unarchive/restore (§4.8); assets are
 * counted and purged with the project.
 */

type ProjectRow = Pick<
  ProjectDoc,
  | '_id'
  | 'workspaceId'
  | 'name'
  | 'clientName'
  | 'description'
  | 'workStatus'
  | 'state'
  | 'createdBy'
  | 'createdAt'
  | 'updatedAt'
> & { archivedAt?: Date | null; trashedAt?: Date | null; purgeAt?: Date | null; rev?: number };

export interface ProjectView {
  id: string;
  name: string;
  clientName: string;
  description: string;
  workStatus: WorkStatus;
  state: ProjectState;
  readOnly: boolean;
  createdBy: { id: string; name: string };
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
  rev: number;
  /** For the PR-03 / PR-06 dialogs and project cards. Review links are counted from Week 2 Day 6. */
  counts: { assets: number; activeReviewLinks: number };
}

async function toViews(rows: ProjectRow[]): Promise<ProjectView[]> {
  const [users, assetCounts] = await Promise.all([
    findUsersByIds(rows.map((r) => r.createdBy)),
    rows.length
      ? countActiveAssetsByProject(
          rows[0]!.workspaceId,
          rows.map((r) => r._id),
        )
      : new Map<string, number>(),
  ]);
  return rows.map((r) => ({
    id: r._id,
    name: r.name,
    clientName: r.clientName,
    description: r.description ?? '',
    workStatus: r.workStatus,
    state: r.state,
    readOnly: r.state === 'archived',
    createdBy: { id: r.createdBy, name: displayName(users.get(r.createdBy)) },
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    archivedAt: r.archivedAt ?? null,
    rev: r.rev ?? 0,
    counts: { assets: assetCounts.get(r._id) ?? 0, activeReviewLinks: 0 },
  }));
}

const toView = async (row: ProjectRow) => (await toViews([row]))[0] as ProjectView;

const nameTaken = (name: string) =>
  new AppError({
    status: 409,
    code: 'PROJECT_NAME_TAKEN',
    messageId: 'FD-28',
    field: 'name',
    params: { item: 'project', value: name },
  });

const archivedError = () => new AppError({ status: 409, code: 'PROJECT_ARCHIVED', messageId: 'PR-02' });

const isDuplicateKey = (error: unknown) => (error as { code?: number }).code === 11000;

async function isNameLive(workspaceId: string, name: string, exceptId?: string): Promise<boolean> {
  return Boolean(
    await Project.exists({
      workspaceId,
      nameKey: nameKeyOf(name),
      state: { $in: ['active', 'archived'] },
      ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Guards for this and other modules
// ---------------------------------------------------------------------------------------------

/** Any project that isn't in Trash (BR-20.1). */
export async function requireReadableProject(workspaceId: string, projectId: string): Promise<ProjectDoc> {
  const project = await Project.findOne({ workspaceId, _id: projectId, state: { $ne: 'in_trash' } }).lean();
  if (!project) throw notFound('PROJECT_NOT_FOUND');
  return project;
}

/** An Active project; Archived → 409 PR-02 (BR-19.1). */
export async function requireWritableProject(workspaceId: string, projectId: string): Promise<ProjectDoc> {
  const project = await requireReadableProject(workspaceId, projectId);
  if (project.state === 'archived') throw archivedError();
  return project;
}

// ---------------------------------------------------------------------------------------------
// P-16 Create, P-17 Edit, list and read
// ---------------------------------------------------------------------------------------------

export async function createProject(input: {
  workspaceId: string;
  userId: string;
  name: string;
  clientName: string;
  description?: string | undefined;
  workStatus: WorkStatus;
  actor: AuditActor;
}): Promise<ProjectView> {
  if (await isNameLive(input.workspaceId, input.name)) throw nameTaken(input.name);
  try {
    const project = await withTransaction(async (session) => {
      const [created] = await Project.create(
        [
          {
            workspaceId: input.workspaceId,
            name: input.name,
            nameKey: nameKeyOf(input.name),
            clientName: input.clientName,
            description: input.description ?? '',
            workStatus: input.workStatus,
            createdBy: input.userId,
          },
        ],
        { session },
      );
      if (!created) throw new Error('Project was not created');
      await recordAudit(
        input.actor,
        {
          action: 'PROJECT_CREATED',
          workspaceId: input.workspaceId,
          entityType: 'project',
          entityId: created._id,
          metadata: { name: created.name },
        },
        session,
      );
      return created.toObject();
    });
    return await toView(project);
  } catch (error) {
    // Two people creating the same name at the same moment: the unique index decides (P-16).
    if (isDuplicateKey(error)) throw nameTaken(input.name);
    throw error;
  }
}

export async function listProjects(input: {
  workspaceId: string;
  state: 'active' | 'archived';
  workStatus?: WorkStatus | undefined;
  q?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}): Promise<Page<ProjectView>> {
  const limit = pageSize(input.limit);
  const filter: Record<string, unknown> = { workspaceId: input.workspaceId, state: input.state };
  if (input.workStatus) filter.workStatus = input.workStatus;

  if (input.q) {
    const minChars = cfg.get('CFG-20');
    if (input.q.length < minChars) {
      throw new AppError({
        status: 400,
        code: 'VALIDATION_FAILED',
        messageId: 'GEN-09',
        params: { n: 1 },
        fields: [{ field: 'q', messageId: 'FD-32', params: { n: minChars } }],
      });
    }
    const pattern = containsRegex(input.q);
    filter.$or = [{ name: pattern }, { clientName: pattern }];
  }

  // Default sort: recently updated first (G-23).
  const cursor = decodeCursor(input.cursor);
  if (cursor) {
    const at = new Date(cursor.value);
    filter.$and = [{ $or: [{ updatedAt: { $lt: at } }, { updatedAt: at, _id: { $lt: cursor.id } }] }];
  }

  const rows = await Project.find(filter)
    .sort({ updatedAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean();
  const pageRows = rows.slice(0, limit);
  const last = pageRows.at(-1);
  return {
    items: await toViews(pageRows),
    nextCursor: rows.length > limit && last ? encodeCursor(last.updatedAt, last._id) : null,
  };
}

export async function getProject(workspaceId: string, projectId: string): Promise<ProjectView> {
  return toView(await requireReadableProject(workspaceId, projectId));
}

export async function updateProject(input: {
  workspaceId: string;
  projectId: string;
  userId: string;
  scope: PermissionScope;
  rev: number;
  changes: {
    name?: string | undefined;
    clientName?: string | undefined;
    description?: string | undefined;
    workStatus?: WorkStatus | undefined;
  };
  actor: AuditActor;
}): Promise<ProjectView> {
  const current = await requireWritableProject(input.workspaceId, input.projectId);
  // A Member may edit only the projects they created (AC-17.1).
  if (input.scope === 'own' && current.createdBy !== input.userId) throw forbidden();

  const $set: Record<string, unknown> = {};
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of ['name', 'clientName', 'description', 'workStatus'] as const) {
    const value = input.changes[key];
    if (value !== undefined && value !== current[key]) {
      $set[key] = value;
      changed[key] = { from: current[key], to: value };
    }
  }
  if (typeof $set.name === 'string') {
    if (await isNameLive(input.workspaceId, $set.name, current._id)) throw nameTaken($set.name);
    $set.nameKey = nameKeyOf($set.name);
  }

  try {
    const updated = await withTransaction(async (session) => {
      const row = await Project.findOneAndUpdate(
        { workspaceId: input.workspaceId, _id: current._id, rev: input.rev, state: 'active' },
        { $set },
        { returnDocument: 'after', runValidators: true, session },
      ).lean();
      if (!row) {
        const latest = await Project.findOne({ workspaceId: input.workspaceId, _id: current._id })
          .session(session)
          .lean();
        if (latest?.state === 'archived') throw archivedError();
        if (!latest || latest.state === 'in_trash') throw notFound('PROJECT_NOT_FOUND');
        throw revisionConflict({ name: 'Someone', time: formatIstDateTime(latest.updatedAt) });
      }
      if (Object.keys(changed).length > 0) {
        await recordAudit(
          input.actor,
          {
            action: 'PROJECT_UPDATED',
            workspaceId: input.workspaceId,
            entityType: 'project',
            entityId: current._id,
            metadata: { changes: changed },
          },
          session,
        );
      }
      return row;
    });
    return await toView(updated);
  } catch (error) {
    if (isDuplicateKey(error) && typeof $set.name === 'string') throw nameTaken($set.name);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// P-19 Archive / unarchive
// ---------------------------------------------------------------------------------------------

async function moveState(input: {
  workspaceId: string;
  projectId: string;
  from: ProjectState[];
  set: Record<string, unknown>;
  action: 'PROJECT_ARCHIVED' | 'PROJECT_UNARCHIVED';
  actor: AuditActor;
}): Promise<ProjectView> {
  const current = await requireReadableProject(input.workspaceId, input.projectId);
  if (!input.from.includes(current.state)) {
    throw new AppError({
      status: 409,
      code: 'PROJECT_STATE_CHANGED',
      messageId: current.state === 'archived' ? 'PR-02' : 'GEN-01',
    });
  }
  const updated = await withTransaction(async (session) => {
    const row = await Project.findOneAndUpdate(
      { workspaceId: input.workspaceId, _id: current._id, state: { $in: input.from } },
      { $set: input.set },
      { returnDocument: 'after', session },
    ).lean();
    if (!row) throw new AppError({ status: 409, code: 'PROJECT_STATE_CHANGED', messageId: 'GEN-01' });
    // Archive pauses the project's Active review links; unarchive re-activates Paused links
    // whose expiry hasn't passed (AC-19.2).
    if (input.action === 'PROJECT_ARCHIVED') await pauseProjectLinks(input.workspaceId, current._id, session);
    else await resumeProjectLinks(input.workspaceId, current._id, session);
    await recordAudit(
      input.actor,
      { action: input.action, workspaceId: input.workspaceId, entityType: 'project', entityId: current._id },
      session,
    );
    return row;
  });
  return toView(updated);
}

export const archiveProject = (workspaceId: string, projectId: string, actor: AuditActor) =>
  moveState({
    workspaceId,
    projectId,
    from: ['active'],
    set: { state: 'archived', archivedAt: new Date() },
    action: 'PROJECT_ARCHIVED',
    actor,
  });

export const unarchiveProject = (workspaceId: string, projectId: string, actor: AuditActor) =>
  moveState({
    workspaceId,
    projectId,
    from: ['archived'],
    set: { state: 'active', archivedAt: null },
    action: 'PROJECT_UNARCHIVED',
    actor,
  });

// ---------------------------------------------------------------------------------------------
// P-20 Trash / restore / purge
// ---------------------------------------------------------------------------------------------

export async function trashProject(input: {
  workspaceId: string;
  projectId: string;
  userId: string;
  confirmName: string;
  actor: AuditActor;
}): Promise<{ project: ProjectView; deletesOn: string }> {
  const current = await requireReadableProject(input.workspaceId, input.projectId);
  if (input.confirmName !== current.name) {
    throw new AppError({
      status: 422,
      code: 'CONFIRM_NAME_MISMATCH',
      messageId: 'PR-14',
      field: 'confirmName',
    });
  }
  const now = new Date();
  const purgeAt = new Date(now.getTime() + cfg.get('CFG-18') * 1000);
  const updated = await withTransaction(async (session) => {
    const row = await Project.findOneAndUpdate(
      { workspaceId: input.workspaceId, _id: current._id, state: { $in: ['active', 'archived'] } },
      {
        $set: {
          state: 'in_trash',
          previousState: current.state,
          trashedAt: now,
          trashedBy: input.userId,
          purgeAt,
        },
      },
      { returnDocument: 'after', session },
    ).lean();
    if (!row) throw notFound('PROJECT_NOT_FOUND');
    // The project's review links become Paused (guests see RV-03).
    await pauseProjectLinks(input.workspaceId, current._id, session);
    await recordAudit(
      input.actor,
      {
        action: 'PROJECT_TRASHED',
        workspaceId: input.workspaceId,
        entityType: 'project',
        entityId: current._id,
      },
      session,
    );
    return row;
  });
  return { project: await toView(updated), deletesOn: formatIstDate(purgeAt) };
}

export interface RestoreResult {
  project: ProjectView;
  /** Set when the name was taken meanwhile and the project was renamed (PR-09). */
  renamedFrom: string | null;
}

async function freeRestoreName(workspaceId: string, name: string, session: ClientSession): Promise<string> {
  for (let n = 1; n < 50; n += 1) {
    const candidate = n === 1 ? `${name} (restored)` : `${name} (restored ${n})`;
    const taken = await Project.exists({
      workspaceId,
      nameKey: nameKeyOf(candidate),
      state: { $in: ['active', 'archived'] },
    }).session(session);
    if (!taken) return candidate;
  }
  throw new Error('Could not find a free name for the restored project');
}

export async function restoreProject(
  workspaceId: string,
  projectId: string,
  actor: AuditActor,
): Promise<RestoreResult> {
  const current = await Project.findOne({ workspaceId, _id: projectId, state: 'in_trash' }).lean();
  if (!current) throw notFound('PROJECT_NOT_FOUND');

  return withTransaction(async (session) => {
    let name = current.name;
    let renamedFrom: string | null = null;
    const clash = await Project.exists({
      workspaceId,
      nameKey: current.nameKey,
      state: { $in: ['active', 'archived'] },
      _id: { $ne: current._id },
    }).session(session);
    if (clash) {
      renamedFrom = current.name;
      name = await freeRestoreName(workspaceId, current.name, session);
    }
    const previous = current.previousState === 'archived' ? 'archived' : 'active';
    const row = await Project.findOneAndUpdate(
      { workspaceId, _id: current._id, state: 'in_trash' },
      {
        $set: {
          state: previous,
          name,
          nameKey: nameKeyOf(name),
          previousState: null,
          trashedAt: null,
          trashedBy: null,
          purgeAt: null,
        },
      },
      { returnDocument: 'after', session },
    ).lean();
    if (!row) throw notFound('PROJECT_NOT_FOUND');
    // Week 2: links whose expiry hasn't passed become Active again (only if back to Active).
    // Back to Active: its Paused review links resume (or show Expired). Archived: they stay Paused.
    if (row.state === 'active') await resumeProjectLinks(workspaceId, current._id, session);
    await recordAudit(
      actor,
      {
        action: 'PROJECT_RESTORED',
        workspaceId,
        entityType: 'project',
        entityId: current._id,
        metadata: renamedFrom ? { renamedFrom, renamedTo: name } : {},
      },
      session,
    );
    return { project: await toView(row), renamedFrom };
  });
}

export interface TrashItem {
  type: 'project';
  id: string;
  name: string;
  trashedAt: Date | null;
  trashedBy: { id: string | null; name: string };
  deletesOn: Date | null;
}

/** Projects on the Trash page (P-20 step 3); the controller adds assets in Trash (P-28). */
export async function listTrash(workspaceId: string): Promise<TrashItem[]> {
  const rows = await Project.find({ workspaceId, state: 'in_trash' }).sort({ trashedAt: -1 }).lean();
  const users = await findUsersByIds(rows.map((r) => r.trashedBy).filter((id): id is string => Boolean(id)));
  return rows.map((r) => ({
    type: 'project' as const,
    id: r._id,
    name: r.name,
    trashedAt: r.trashedAt ?? null,
    trashedBy: {
      id: r.trashedBy ?? null,
      name: r.trashedBy ? displayName(users.get(r.trashedBy)) : 'Unknown',
    },
    deletesOn: r.purgeAt ?? null,
  }));
}

/**
 * Purge job (P-20 step 5): deletes projects whose Trash period has ended. Runs in the worker
 * every CFG-77. Reads across workspaces, so it opts out of the tenant check explicitly.
 * `deleteChildren` removes the project's assets (files, previews, versions) and folders first;
 * review links and exports join it in Weeks 2–3.
 */
export async function purgeExpiredProjects(
  now = new Date(),
  deleteChildren?: (workspaceId: string, projectId: string) => Promise<void>,
): Promise<number> {
  const due = await Project.find({ state: 'in_trash', purgeAt: { $lte: now } })
    .setOptions({ skipTenantCheck: true })
    .select({ _id: 1, workspaceId: 1, name: 1 })
    .limit(100)
    .lean();
  let purged = 0;
  for (const project of due) {
    if (deleteChildren) {
      try {
        await deleteChildren(project.workspaceId, project._id);
      } catch (error) {
        // Keep the project (and what's left of it) for the next run rather than orphan files.
        logger.error({ err: error, projectId: project._id }, 'Project purge failed; will retry next run');
        continue;
      }
    }
    const result = await Project.deleteOne({
      workspaceId: project.workspaceId,
      _id: project._id,
      state: 'in_trash',
    });
    if (result.deletedCount === 1) {
      purged += 1;
      await recordAudit(systemActor(), {
        action: 'PROJECT_PURGED',
        workspaceId: project.workspaceId,
        entityType: 'project',
        entityId: project._id,
        metadata: { name: project.name },
      });
    }
  }
  return purged;
}

/** Project name for messages and emails, whatever its state; null when it no longer exists. */
/** Name and state for the guest review checks (P-33 step 1). */
export async function findProjectBrief(
  workspaceId: string,
  projectId: string,
): Promise<{ id: string; name: string; state: ProjectState } | null> {
  const row = await Project.findOne({ workspaceId, _id: projectId }).select({ name: 1, state: 1 }).lean();
  return row ? { id: row._id, name: row.name, state: row.state } : null;
}

export async function findProjectName(workspaceId: string, projectId: string): Promise<string | null> {
  const row = await Project.findOne({ workspaceId, _id: projectId }).select({ name: 1 }).lean();
  return row?.name ?? null;
}
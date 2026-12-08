// File: src/modules/folders/folder.service.ts

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { notFound, revisionConflict } from '../../errors/http-errors.js';
import { formatIstDateTime } from '../../utils/dates.js';
import { countAssetsInFolder } from '../assets/asset.service.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { requireReadableProject, requireWritableProject } from '../projects/project.service.js';

import { Folder } from './folder.model.js';

/**
 * Folders in a project's library (P-18). Writes need an Active project (PR-02 when archived).
 * Asset counts for "isn't empty" (PR-11) are added with assets in Week 2.
 */

export interface FolderView {
  id: string;
  name: string;
  parentFolderId: string | null;
  depth: number;
  rev: number;
}

const toView = (f: {
  _id: string;
  name: string;
  parentFolderId?: string | null;
  depth: number;
  rev?: number;
}): FolderView => ({
  id: f._id,
  name: f.name,
  parentFolderId: f.parentFolderId ?? null,
  depth: f.depth,
  rev: f.rev ?? 0,
});

const keyOf = (name: string) => name.normalize('NFKC').trim().toLowerCase();

const nameTaken = (name: string) =>
  new AppError({
    status: 409,
    code: 'FOLDER_NAME_TAKEN',
    messageId: 'FD-28',
    field: 'name',
    params: { item: 'folder', value: name },
  });

const isDuplicateKey = (error: unknown) => (error as { code?: number }).code === 11000;

/** Every folder in the project, sorted for building the tree (parents before children). */
export async function listFolders(workspaceId: string, projectId: string): Promise<FolderView[]> {
  await requireReadableProject(workspaceId, projectId);
  const rows = await Folder.find({ workspaceId, projectId }).sort({ depth: 1, nameKey: 1 }).lean();
  return rows.map(toView);
}

export async function createFolder(input: {
  workspaceId: string;
  projectId: string;
  userId: string;
  name: string;
  parentFolderId?: string | null | undefined;
  actor: AuditActor;
}): Promise<FolderView> {
  await requireWritableProject(input.workspaceId, input.projectId);

  let depth = 1;
  const parentId = input.parentFolderId ?? null;
  if (parentId) {
    const parent = await Folder.findOne({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      _id: parentId,
    }).lean();
    if (!parent) throw notFound('FOLDER_NOT_FOUND');
    depth = parent.depth + 1;
  }
  const maxDepth = cfg.get('CFG-21');
  if (depth > maxDepth) {
    throw new AppError({
      status: 422,
      code: 'FOLDER_TOO_DEEP',
      messageId: 'PR-10',
      params: { max: maxDepth },
    });
  }

  try {
    const folder = await withTransaction(async (session) => {
      const [created] = await Folder.create(
        [
          {
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            parentFolderId: parentId,
            parentKey: parentId ?? 'root',
            name: input.name,
            nameKey: keyOf(input.name),
            depth,
            createdBy: input.userId,
          },
        ],
        { session },
      );
      if (!created) throw new Error('Folder was not created');
      await recordAudit(
        input.actor,
        {
          action: 'FOLDER_CREATED',
          workspaceId: input.workspaceId,
          entityType: 'folder',
          entityId: created._id,
          metadata: { projectId: input.projectId, name: created.name, depth },
        },
        session,
      );
      return created.toObject();
    });
    return toView(folder);
  } catch (error) {
    if (isDuplicateKey(error)) throw nameTaken(input.name);
    throw error;
  }
}

export async function renameFolder(input: {
  workspaceId: string;
  projectId: string;
  folderId: string;
  rev: number;
  name: string;
  actor: AuditActor;
}): Promise<FolderView> {
  await requireWritableProject(input.workspaceId, input.projectId);
  const current = await Folder.findOne({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    _id: input.folderId,
  }).lean();
  if (!current) throw notFound('FOLDER_NOT_FOUND');
  if (current.name === input.name) return toView(current);

  try {
    const folder = await withTransaction(async (session) => {
      const row = await Folder.findOneAndUpdate(
        { workspaceId: input.workspaceId, projectId: input.projectId, _id: current._id, rev: input.rev },
        { $set: { name: input.name, nameKey: keyOf(input.name) } },
        { returnDocument: 'after', session },
      ).lean();
      if (!row) throw revisionConflict({ name: 'Someone', time: formatIstDateTime(current.updatedAt) });
      await recordAudit(
        input.actor,
        {
          action: 'FOLDER_UPDATED',
          workspaceId: input.workspaceId,
          entityType: 'folder',
          entityId: current._id,
          metadata: { from: current.name, to: input.name },
        },
        session,
      );
      return row;
    });
    return toView(folder);
  } catch (error) {
    if (isDuplicateKey(error)) throw nameTaken(input.name);
    throw error;
  }
}

/** Delete only when empty (PR-11): no sub-folders and no assets (Active or in Trash). */
export async function deleteFolder(input: {
  workspaceId: string;
  projectId: string;
  folderId: string;
  actor: AuditActor;
}): Promise<void> {
  await requireWritableProject(input.workspaceId, input.projectId);
  const folder = await Folder.findOne({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    _id: input.folderId,
  }).lean();
  if (!folder) throw notFound('FOLDER_NOT_FOUND');

  const children =
    (await Folder.countDocuments({ workspaceId: input.workspaceId, parentFolderId: folder._id })) +
    (await countAssetsInFolder(input.workspaceId, folder._id));
  if (children > 0) {
    throw new AppError({
      status: 409,
      code: 'FOLDER_NOT_EMPTY',
      messageId: 'PR-11',
      params: { n: children },
    });
  }

  await withTransaction(async (session) => {
    const result = await Folder.deleteOne({ workspaceId: input.workspaceId, _id: folder._id }, { session });
    if (result.deletedCount !== 1) throw notFound('FOLDER_NOT_FOUND');
    await recordAudit(
      input.actor,
      {
        action: 'FOLDER_DELETED',
        workspaceId: input.workspaceId,
        entityType: 'folder',
        entityId: folder._id,
        metadata: { projectId: input.projectId, name: folder.name },
      },
      session,
    );
  });
}

/** Used by the project purge job: removes every folder of a purged project. */
export async function deleteProjectFolders(workspaceId: string, projectId: string): Promise<void> {
  await Folder.deleteMany({ workspaceId, projectId });
}

/** True if the folder exists in this project (used when starting an upload). */
export async function folderExistsInProject(
  workspaceId: string,
  projectId: string,
  folderId: string,
): Promise<boolean> {
  return Boolean(await Folder.exists({ workspaceId, projectId, _id: folderId }));
}

/** A folder of this project, or null (moving assets, P-27; BR-27.1 keeps moves inside one project). */
export async function findProjectFolder(
  workspaceId: string,
  projectId: string,
  folderId: string,
): Promise<{ id: string; name: string } | null> {
  const row = await Folder.findOne({ workspaceId, projectId, _id: folderId }).select({ name: 1 }).lean();
  return row ? { id: row._id, name: row.name } : null;
}
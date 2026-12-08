// File: src/modules/projects/projects.controller.ts

import type { Request, RequestHandler } from 'express';

import { cfg } from '../../config/cfg.service.js';
import { notFound } from '../../errors/http-errors.js';
import { validated } from '../../middleware/validate.js';
import { formatMessage, type MessageId, type MessageParams } from '../../shared/messages/index.js';
import {
  CreateProjectBody,
  CreateFolderBody,
  FolderParams,
  ListProjectsQuery,
  ProjectParams,
  RenameFolderBody,
  TagBody,
  TagParams,
  TrashProjectBody,
  UpdateProjectBody,
} from '../../shared/schemas/projects.js';
import { listTrashedAssets } from '../assets/asset-trash.service.js';
import { actorFromRequest } from '../audit/audit.service.js';
import { createFolder, deleteFolder, listFolders, renameFolder } from '../folders/folder.service.js';
import { createTag, deleteTag, listTags, renameTag } from '../tags/tag.service.js';

import {
  archiveProject,
  createProject,
  getProject,
  listProjects,
  listTrash,
  restoreProject,
  trashProject,
  unarchiveProject,
  updateProject,
} from './project.service.js';

function ctx(req: Request) {
  if (!req.workspace || !req.auth) throw notFound('WORKSPACE_NOT_FOUND');
  return { workspaceId: req.workspace.id, userId: req.auth.userId, actor: actorFromRequest(req) };
}

const notice = (messageId: MessageId, params: MessageParams = {}) => ({
  messageId,
  message: formatMessage(messageId, params),
  params,
});

// ---------- Projects (P-16, P-17, P-19, P-20) ----------

export const listProjectsHandler = validated({ query: ListProjectsQuery }, async ({ query }, req, res) => {
  res.json(await listProjects({ workspaceId: ctx(req).workspaceId, ...query }));
});

export const createProjectHandler = validated({ body: CreateProjectBody }, async ({ body }, req, res) => {
  const c = ctx(req);
  const project = await createProject({ ...c, ...body });
  res.status(201).json({ project, ...notice('PR-01', { name: project.name }) });
});

export const getProjectHandler = validated({ params: ProjectParams }, async ({ params }, req, res) => {
  const project = await getProject(ctx(req).workspaceId, params.projectId);
  res.json({ ...project, readOnlyNotice: project.readOnly ? notice('PR-02') : null });
});

export const updateProjectHandler = validated(
  { params: ProjectParams, body: UpdateProjectBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const { rev, ...changes } = body;
    const project = await updateProject({
      ...c,
      projectId: params.projectId,
      scope: req.permissionScope ?? 'own',
      rev,
      changes,
    });
    res.json({ ...project, ...notice('GEN-11') });
  },
);

export const archiveProjectHandler = validated({ params: ProjectParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  const project = await archiveProject(c.workspaceId, params.projectId, c.actor);
  res.json({ project, ...notice('PR-04', { name: project.name }) });
});

export const unarchiveProjectHandler = validated({ params: ProjectParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  const project = await unarchiveProject(c.workspaceId, params.projectId, c.actor);
  res.json({ project, ...notice('PR-05', { name: project.name }) });
});

export const trashProjectHandler = validated(
  { params: ProjectParams, body: TrashProjectBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const { project, deletesOn } = await trashProject({
      ...c,
      projectId: params.projectId,
      confirmName: body.confirmName,
    });
    res.json({ project, ...notice('PR-07', { name: project.name, date: deletesOn }) });
  },
);

export const restoreProjectHandler = validated({ params: ProjectParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  const { project, renamedFrom } = await restoreProject(c.workspaceId, params.projectId, c.actor);
  res.json({
    project,
    ...(renamedFrom ? notice('PR-09', { name: renamedFrom }) : notice('PR-08', { name: project.name })),
  });
});

/** GET /w/:slug/trash — P-20 step 3: projects and assets in Trash, most recently deleted first. */
export const listTrashHandler: RequestHandler = async (req, res) => {
  const workspaceId = ctx(req).workspaceId;
  const [projects, assets] = await Promise.all([listTrash(workspaceId), listTrashedAssets(workspaceId)]);
  const items = [...projects, ...assets].sort(
    (a, b) => (b.trashedAt?.getTime() ?? 0) - (a.trashedAt?.getTime() ?? 0),
  );
  res.json({ items, retentionDays: Math.round(cfg.get('CFG-18') / 86_400) });
};

// ---------- Folders (P-18) ----------

export const listFoldersHandler = validated({ params: ProjectParams }, async ({ params }, req, res) => {
  res.json({
    folders: await listFolders(ctx(req).workspaceId, params.projectId),
    maxDepth: cfg.get('CFG-21'),
  });
});

export const createFolderHandler = validated(
  { params: ProjectParams, body: CreateFolderBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const folder = await createFolder({
      ...c,
      projectId: params.projectId,
      name: body.name,
      parentFolderId: body.parentFolderId,
    });
    res.status(201).json(folder);
  },
);

export const renameFolderHandler = validated(
  { params: FolderParams, body: RenameFolderBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const folder = await renameFolder({
      ...c,
      projectId: params.projectId,
      folderId: params.folderId,
      ...body,
    });
    res.json({ ...folder, ...notice('GEN-11') });
  },
);

export const deleteFolderHandler = validated({ params: FolderParams }, async ({ params }, req, res) => {
  const c = ctx(req);
  await deleteFolder({ ...c, projectId: params.projectId, folderId: params.folderId });
  res.status(204).end();
});

// ---------- Tags (P-18) ----------

export const listTagsHandler: RequestHandler = async (req, res) => {
  res.json({ tags: await listTags(ctx(req).workspaceId) });
};

export const createTagHandler = validated({ body: TagBody }, async ({ body }, req, res) => {
  res.status(201).json(await createTag({ ...ctx(req), name: body.name }));
});

export const renameTagHandler = validated(
  { params: TagParams, body: TagBody },
  async ({ params, body }, req, res) => {
    const tag = await renameTag({ ...ctx(req), tagId: params.tagId, name: body.name });
    res.json({ ...tag, ...notice('GEN-11') });
  },
);

export const deleteTagHandler = validated({ params: TagParams }, async ({ params }, req, res) => {
  await deleteTag({ ...ctx(req), tagId: params.tagId });
  res.status(204).end();
});
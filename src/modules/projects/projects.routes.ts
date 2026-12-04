// File: src/modules/projects/projects.routes.ts

import { Router } from 'express';

import { permit } from '../../middleware/permit.js';

import {
  archiveProjectHandler,
  createFolderHandler,
  createProjectHandler,
  createTagHandler,
  deleteFolderHandler,
  deleteTagHandler,
  getProjectHandler,
  listFoldersHandler,
  listProjectsHandler,
  listTagsHandler,
  listTrashHandler,
  renameFolderHandler,
  renameTagHandler,
  restoreProjectHandler,
  trashProjectHandler,
  unarchiveProjectHandler,
  updateProjectHandler,
} from './projects.controller.js';

/** /api/v1/w/:slug/projects — P-16 to P-20, with folders (P-18) under each project. */
export function createProjectRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/', permit('projects:view'), listProjectsHandler);
  router.post('/', permit('projects:create'), createProjectHandler);
  router.get('/:projectId', permit('projects:view'), getProjectHandler);
  // Members may edit only projects they created; the service checks ownership (AC-17.1).
  router.patch('/:projectId', permit('projects:update'), updateProjectHandler);
  router.post('/:projectId/archive', permit('projects:archive'), archiveProjectHandler);
  router.post('/:projectId/unarchive', permit('projects:archive'), unarchiveProjectHandler);
  router.post('/:projectId/trash', permit('projects:delete'), trashProjectHandler);
  router.post('/:projectId/restore', permit('projects:delete'), restoreProjectHandler);

  router.get('/:projectId/folders', permit('projects:view'), listFoldersHandler);
  router.post('/:projectId/folders', permit('projects:organise'), createFolderHandler);
  router.patch('/:projectId/folders/:folderId', permit('projects:organise'), renameFolderHandler);
  router.delete('/:projectId/folders/:folderId', permit('projects:organise'), deleteFolderHandler);
  return router;
}

/** /api/v1/w/:slug/tags — workspace tags (P-18). */
export function createTagRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/', permit('projects:view'), listTagsHandler);
  router.post('/', permit('projects:organise'), createTagHandler);
  router.patch('/:tagId', permit('projects:organise'), renameTagHandler);
  router.delete('/:tagId', permit('projects:organise'), deleteTagHandler);
  return router;
}

/** /api/v1/w/:slug/trash — the Trash page (P-20 step 3; assets join in Week 2). */
export function createTrashRoutes(): Router {
  const router = Router({ mergeParams: true });
  router.get('/', permit('projects:delete'), listTrashHandler);
  return router;
}

// File: src/modules/projects/index.ts

import './projects.openapi.js';

export { createProjectRoutes, createTagRoutes, createTrashRoutes } from './projects.routes.js';
export { purgeExpiredProjects, requireReadableProject, requireWritableProject } from './project.service.js';

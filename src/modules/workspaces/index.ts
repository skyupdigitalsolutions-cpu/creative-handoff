// File: src/modules/workspaces/index.ts

import './workspace-context.openapi.js';
import './workspace.openapi.js';

export { createWorkspaceRoutes } from './workspace.routes.js';
export { createWorkspacesRouter } from './workspaces.routes.js';
export { Workspace, type WorkspaceDoc } from './workspace.model.js';

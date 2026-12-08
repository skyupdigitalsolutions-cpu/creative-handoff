// File: src/modules/projects/projects.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { PROJECT_STATES, WORK_STATUSES } from '../../shared/enums/index.js';
import {
  CreateFolderBody,
  CreateProjectBody,
  ListProjectsQuery,
  RenameFolderBody,
  TagBody,
  TrashProjectBody,
  UpdateProjectBody,
} from '../../shared/schemas/projects.js';
import { bearerAuth } from '../workspaces/workspace-context.openapi.js';

const security = [{ [bearerAuth.name]: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const Message = z.object({
  messageId: z.string(),
  message: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
const slug = z.object({ slug: z.string() });
const projectParams = slug.extend({ projectId: z.string() });
const folderParams = projectParams.extend({ folderId: z.string() });
const tagParams = slug.extend({ tagId: z.string() });
const archived = { ...errorResponses[409], description: 'PR-02 the project is archived (read-only)' };

const ProjectSchema = registry.register(
  'Project',
  z.object({
    id: z.string(),
    name: z.string(),
    clientName: z.string(),
    description: z.string(),
    workStatus: z.enum(WORK_STATUSES),
    state: z.enum(PROJECT_STATES),
    readOnly: z.boolean(),
    createdBy: z.object({ id: z.string(), name: z.string() }),
    createdAt: z.string().openapi({ format: 'date-time' }),
    updatedAt: z.string().openapi({ format: 'date-time' }),
    archivedAt: z.string().nullable().openapi({ format: 'date-time' }),
    rev: z.number().int(),
    counts: z.object({ assets: z.number().int(), activeReviewLinks: z.number().int() }),
  }),
);

const FolderSchema = registry.register(
  'Folder',
  z.object({
    id: z.string(),
    name: z.string(),
    parentFolderId: z.string().nullable(),
    depth: z.number().int(),
    rev: z.number().int(),
  }),
);

const TagSchema = registry.register(
  'Tag',
  z.object({ id: z.string(), name: z.string(), usage: z.number().int() }),
);

const withProject = json(z.object({ project: ProjectSchema }).extend(Message.shape));

// ---------- Projects ----------

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/projects',
  tags: ['Projects'],
  summary: 'Projects, recently updated first, with Load more (G-23)',
  security,
  request: { params: slug, query: ListProjectsQuery },
  responses: {
    200: {
      description: 'A page of projects',
      ...json(z.object({ items: z.array(ProjectSchema), nextCursor: z.string().nullable() })),
    },
    400: { ...errorResponses[400], description: 'FD-32 search too short' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/projects',
  tags: ['Projects'],
  summary: 'Create a project (P-16)',
  security,
  request: { params: slug, body: json(CreateProjectBody) },
  responses: {
    201: { description: 'PR-01', ...withProject },
    400: errorResponses[400],
    409: { ...errorResponses[409], description: 'FD-28 name already used' },
  },
});

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/projects/{projectId}',
  tags: ['Projects'],
  summary: 'One project (PR-02 notice when archived)',
  security,
  request: { params: projectParams },
  responses: { 200: { description: 'Project', ...json(ProjectSchema) }, 404: errorResponses[404] },
});

registry.registerPath({
  method: 'patch',
  path: '/w/{slug}/projects/{projectId}',
  tags: ['Projects'],
  summary: 'Edit a project (P-17). Members only for projects they created.',
  security,
  request: { params: projectParams, body: json(UpdateProjectBody) },
  responses: {
    200: { description: 'GEN-11', ...json(ProjectSchema.extend(Message.shape)) },
    403: errorResponses[403],
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'PR-02 archived; GEN-05 changed meanwhile; FD-28 name used' },
  },
});

for (const [action, summary, ok] of [
  ['archive', 'Archive (P-19): read-only, review links pause', 'PR-04'],
  ['unarchive', 'Unarchive (P-19)', 'PR-05'],
  ['restore', 'Restore from Trash (P-20)', 'PR-08, or PR-09 when renamed'],
] as const) {
  registry.registerPath({
    method: 'post',
    path: `/w/{slug}/projects/{projectId}/${action}`,
    tags: ['Projects'],
    summary,
    security,
    request: { params: projectParams },
    responses: {
      200: { description: ok, ...withProject },
      403: errorResponses[403],
      404: errorResponses[404],
      409: errorResponses[409],
    },
  });
}

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/projects/{projectId}/trash',
  tags: ['Projects'],
  summary: 'Move to Trash (P-20). Type the project name to confirm.',
  security,
  request: { params: projectParams, body: json(TrashProjectBody) },
  responses: {
    200: { description: 'PR-07', ...withProject },
    403: errorResponses[403],
    404: errorResponses[404],
    422: { ...errorResponses[400], description: 'PR-14 name mismatch' },
  },
});

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/trash',
  tags: ['Projects'],
  summary: 'Trash: projects and assets with their deletion date (P-20, P-28)',
  security,
  request: { params: slug },
  responses: {
    200: {
      description: 'Trash',
      ...json(
        z.object({
          items: z.array(
            z.object({
              type: z.enum(['project', 'asset']),
              id: z.string(),
              name: z.string(),
              project: z
                .object({ id: z.string(), name: z.string() })
                .optional()
                .openapi({ description: 'For assets: the project they belong to.' }),
              trashedAt: z.string().nullable(),
              trashedBy: z.object({ id: z.string().nullable(), name: z.string() }),
              deletesOn: z.string().nullable(),
            }),
          ),
          retentionDays: z.number().int(),
        }),
      ),
    },
  },
});

// ---------- Folders ----------

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/projects/{projectId}/folders',
  tags: ['Folders'],
  summary: 'All folders in the project (P-18)',
  security,
  request: { params: projectParams },
  responses: {
    200: {
      description: 'Folders',
      ...json(z.object({ folders: z.array(FolderSchema), maxDepth: z.number().int() })),
    },
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/projects/{projectId}/folders',
  tags: ['Folders'],
  summary: 'New folder (P-18)',
  security,
  request: { params: projectParams, body: json(CreateFolderBody) },
  responses: {
    201: { description: 'Created', ...json(FolderSchema) },
    409: { ...archived, description: 'PR-02 archived; FD-28 name used in this folder' },
    422: { ...errorResponses[400], description: 'PR-10 too deep' },
  },
});

registry.registerPath({
  method: 'patch',
  path: '/w/{slug}/projects/{projectId}/folders/{folderId}',
  tags: ['Folders'],
  summary: 'Rename a folder (P-18)',
  security,
  request: { params: folderParams, body: json(RenameFolderBody) },
  responses: {
    200: { description: 'GEN-11', ...json(FolderSchema) },
    404: errorResponses[404],
    409: archived,
  },
});

registry.registerPath({
  method: 'delete',
  path: '/w/{slug}/projects/{projectId}/folders/{folderId}',
  tags: ['Folders'],
  summary: 'Delete an empty folder (P-18)',
  security,
  request: { params: folderParams },
  responses: {
    204: { description: 'Deleted' },
    404: errorResponses[404],
    409: { ...archived, description: 'PR-11 not empty; PR-02 archived' },
  },
});

// ---------- Tags ----------

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/tags',
  tags: ['Tags'],
  summary: 'Workspace tags with usage counts (P-18)',
  security,
  request: { params: slug },
  responses: { 200: { description: 'Tags', ...json(z.object({ tags: z.array(TagSchema) })) } },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/tags',
  tags: ['Tags'],
  summary: 'Create a tag (FF-15: lower case, spaces become hyphens)',
  security,
  request: { params: slug, body: json(TagBody) },
  responses: {
    201: { description: 'Created', ...json(TagSchema) },
    400: errorResponses[400],
    409: errorResponses[409],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/w/{slug}/tags/{tagId}',
  tags: ['Tags'],
  summary: 'Rename a tag (updates every asset)',
  security,
  request: { params: tagParams, body: json(TagBody) },
  responses: {
    200: { description: 'GEN-11', ...json(TagSchema) },
    404: errorResponses[404],
    409: errorResponses[409],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/w/{slug}/tags/{tagId}',
  tags: ['Tags'],
  summary: 'Delete a tag (after the PR-13 confirmation)',
  security,
  request: { params: tagParams },
  responses: { 204: { description: 'Deleted' }, 404: errorResponses[404] },
});
// File: src/shared/schemas/projects.ts

import { z } from 'zod';

import { WORK_STATUSES } from '../enums/index.js';

import { longTextField, msg, recordIdField, shortNameField } from './fields.js';

/** Request bodies for projects, folders and tags (P-16 to P-20). */

const workStatusField = z.enum(WORK_STATUSES, { error: msg('FD-23', { field: 'work status' }) });

export const CreateProjectBody = z.object({
  name: shortNameField('Project name', 2, 80),
  clientName: shortNameField('Client name', 2, 80),
  description: longTextField('Description', 1000).optional(),
  workStatus: workStatusField.default('in_progress'),
});

export const UpdateProjectBody = z.object({
  rev: z.number({ error: 'GEN-09' }).int().min(0),
  name: shortNameField('Project name', 2, 80).optional(),
  clientName: shortNameField('Client name', 2, 80).optional(),
  description: longTextField('Description', 1000).optional(),
  workStatus: workStatusField.optional(),
});

export const ListProjectsQuery = z.object({
  state: z.enum(['active', 'archived']).default('active'),
  workStatus: workStatusField.optional(),
  q: z.string().trim().max(100).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const TrashProjectBody = z.object({ confirmName: z.string({ error: 'PR-14' }) });

export const ProjectParams = z.object({ slug: z.string(), projectId: recordIdField });

export const CreateFolderBody = z.object({
  name: shortNameField('Folder name', 1, 60),
  parentFolderId: recordIdField.nullable().optional(),
});

export const RenameFolderBody = z.object({
  rev: z.number({ error: 'GEN-09' }).int().min(0),
  name: shortNameField('Folder name', 1, 60),
});

export const FolderParams = ProjectParams.extend({ folderId: recordIdField });

/**
 * FF-15 tag: upper case → lower case and spaces → hyphens before checking, then 1–30 of
 * a–z, 0–9 and hyphen.
 */
export const tagNameField = z
  .string({ error: 'FD-24' })
  .transform((v) => v.trim().toLowerCase().replace(/\s+/g, '-'))
  .pipe(z.string().regex(/^[a-z0-9-]{1,30}$/, { error: 'FD-24' }));

export const TagBody = z.object({ name: tagNameField });
export const TagParams = z.object({ slug: z.string(), tagId: recordIdField });

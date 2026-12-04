// File: src/modules/folders/folder.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { revisionPlugin } from '../../database/plugins/revision.plugin.js';
import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';

/**
 * Folder inside a project's library (P-18). At most CFG-21 levels deep. Names are unique within
 * the same parent; top-level folders use parentKey "root" so the unique index works.
 */
const FolderSchema = new Schema(
  {
    _id: idField('fld'),
    workspaceId: { type: String, required: true, immutable: true },
    projectId: { type: String, required: true, immutable: true },
    parentFolderId: { type: String, default: null, immutable: true },
    parentKey: { type: String, required: true, immutable: true },
    name: { type: String, required: true, trim: true },
    nameKey: { type: String, required: true },
    /** 1 = top level. */
    depth: { type: Number, required: true, min: 1, immutable: true },
    createdBy: { type: String, required: true },
    rev: { type: Number, default: 0, min: 0 },
  },
  { ...baseSchemaOptions, collection: 'folders' },
);

FolderSchema.plugin(tenantPlugin, { index: false });
FolderSchema.plugin(revisionPlugin);
FolderSchema.index({ workspaceId: 1, projectId: 1, parentKey: 1, nameKey: 1 }, { unique: true });

export type FolderDoc = InferSchemaType<typeof FolderSchema> & { _id: string };

export const Folder = model('Folder', FolderSchema);

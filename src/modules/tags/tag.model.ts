// File: src/modules/tags/tag.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';

/**
 * Tag (P-18). Tags belong to the workspace; assets store tag IDs, not names, so renaming a tag
 * updates every asset at once (BR-18.2). Names are already normalised (FF-15).
 */
const TagSchema = new Schema(
  {
    _id: idField('tag'),
    workspaceId: { type: String, required: true, immutable: true },
    name: { type: String, required: true },
    createdBy: { type: String, required: true },
  },
  { ...baseSchemaOptions, collection: 'tags' },
);

TagSchema.plugin(tenantPlugin, { index: false });
// PRD §11: tags: workspaceId, name.
TagSchema.index({ workspaceId: 1, name: 1 }, { unique: true });

export type TagDoc = InferSchemaType<typeof TagSchema> & { _id: string };

export const Tag = model('Tag', TagSchema);

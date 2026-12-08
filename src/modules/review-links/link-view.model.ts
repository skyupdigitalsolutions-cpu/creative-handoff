// File: src/modules/review-links/link-view.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';

/**
 * View record (P-33 step 7): link, reviewer session, asset, version and time. One per
 * reviewer per asset per day (IST), enforced by the unique index; the link's view count
 * goes up only when a new record is written.
 */
const LinkViewSchema = new Schema(
  {
    _id: idField('lvw'),
    workspaceId: { type: String, required: true, immutable: true },
    reviewLinkId: { type: String, required: true },
    reviewerSessionId: { type: String, required: true },
    assetId: { type: String, required: true },
    versionId: { type: String, required: true },
    /** "2026-12-08" in IST. */
    day: { type: String, required: true },
  },
  { ...baseSchemaOptions, collection: 'linkViews' },
);

LinkViewSchema.plugin(tenantPlugin, { index: false });
LinkViewSchema.index(
  { workspaceId: 1, reviewLinkId: 1, reviewerSessionId: 1, assetId: 1, day: 1 },
  { unique: true },
);

export type LinkViewDoc = InferSchemaType<typeof LinkViewSchema> & { _id: string };

export const LinkView = model('LinkView', LinkViewSchema);
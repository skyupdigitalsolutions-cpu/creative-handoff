// File: src/modules/comments/comment.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { revisionPlugin } from '../../database/plugins/revision.plugin.js';
import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';
import { COMMENT_STATUSES, COMMENT_VISIBILITIES } from '../../shared/enums/index.js';

/**
 * Comment (P-34, P-39, P-40). Always saved against one asset version and stays there (FR-05):
 * a newer version never takes over an older version's comments or their status.
 *
 * The author is taken from the session (BR-34.1) and stored as it was at that moment, so a
 * guest's name, email and verified tick stay what they were when they commented.
 */
const PinSchema = new Schema(
  { x: { type: Number, required: true }, y: { type: Number, required: true } },
  { _id: false },
);

const AuthorSchema = new Schema(
  {
    type: { type: String, enum: ['user', 'guest'], required: true },
    userId: { type: String, default: null },
    reviewerSessionId: { type: String, default: null },
    reviewLinkId: { type: String, default: null },
    name: { type: String, required: true },
    email: { type: String, required: true },
    /** Guests: email verified (P-35) when the comment was posted. Team members: always true. */
    verified: { type: Boolean, default: false },
  },
  { _id: false },
);

const StatusChangeSchema = new Schema(
  {
    from: { type: String, enum: COMMENT_STATUSES, required: true },
    to: { type: String, enum: COMMENT_STATUSES, required: true },
    byId: { type: String, required: true },
    byName: { type: String, required: true },
    at: { type: Date, required: true },
    note: { type: String, default: '' },
  },
  { _id: false },
);

const CommentSchema = new Schema(
  {
    _id: idField('cmt'),
    workspaceId: { type: String, required: true, immutable: true },
    projectId: { type: String, required: true, immutable: true },
    assetId: { type: String, required: true, immutable: true },
    versionId: { type: String, required: true, immutable: true },
    versionNumber: { type: Number, required: true, immutable: true },
    /** Replies are one level deep (P-34 step 3). */
    parentId: { type: String, default: null, immutable: true },
    /** Plain text (BR-34.3); empty once deleted (the old text is kept in the audit record). */
    text: { type: String, default: '' },
    /** Share of width and height, 0 to 1, 4 decimals (P-34 step 1). */
    pin: { type: PinSchema, default: null },
    /** Pin number on its version, given in order of posting and never reused. */
    pinNumber: { type: Number, default: null },
    /** Seconds into the video (videos only). */
    timeSec: { type: Number, default: null },
    visibility: { type: String, enum: COMMENT_VISIBILITIES, default: 'client', required: true },
    author: { type: AuthorSchema, required: true },
    /** Top-level comments only (replies have no status). */
    status: { type: String, enum: COMMENT_STATUSES, default: null },
    statusHistory: { type: [StatusChangeSchema], default: [] },
    resolvedBy: { type: String, default: null },
    resolvedByName: { type: String, default: null },
    resolvedAt: { type: Date, default: null },
    resolutionNote: { type: String, default: '' },
    editedAt: { type: Date, default: null },
    deletedAt: { type: Date, default: null },
    /** The approval comment or change reason of a decision: can't be edited or deleted (BR-40.1). */
    decisionId: { type: String, default: null },
    rev: { type: Number, default: 0, min: 0 },
  },
  { ...baseSchemaOptions, collection: 'comments' },
);

CommentSchema.plugin(tenantPlugin, { index: false });
CommentSchema.plugin(revisionPlugin);
// The Comments panel: one version's comments, in posting order.
CommentSchema.index({ workspaceId: 1, assetId: 1, versionId: 1, createdAt: 1 });
// Open comments from earlier versions (CM-13).
CommentSchema.index({ workspaceId: 1, assetId: 1, status: 1, versionNumber: 1 });

export type CommentDoc = InferSchemaType<typeof CommentSchema> & {
  _id: string;
  createdAt: Date;
  updatedAt: Date;
};

export const Comment = model('Comment', CommentSchema);
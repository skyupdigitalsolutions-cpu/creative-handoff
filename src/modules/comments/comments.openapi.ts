// File: src/modules/comments/comments.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { COMMENT_STATUSES, COMMENT_VISIBILITIES } from '../../shared/enums/index.js';
import {
  AddCommentBody,
  CommentsQuery,
  CommentStatusBody,
  DeleteCommentBody,
  EditCommentBody,
  GuestAddCommentBody,
  ReviewerCodeBody,
} from '../../shared/schemas/comments.js';
import { bearerAuth } from '../workspaces/workspace-context.openapi.js';

const security = [{ [bearerAuth.name]: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const teamTags = ['Comments'];
const guestTags = ['Review page (guest)'];
const Notice = z.object({
  messageId: z.string(),
  message: z.string(),
  params: z.record(z.string(), z.unknown()),
});
const idempotencyHeader = z.object({
  'idempotency-key': z
    .string()
    .optional()
    .openapi({ description: 'Same key on a retry: never posts twice (BP-13).' }),
});

const CommentBase = z.object({
  id: z.string(),
  versionId: z.string(),
  versionNumber: z.number().int(),
  parentId: z.string().nullable(),
  text: z.string().openapi({ description: 'Plain text (BR-34.3). CM-09 once deleted.' }),
  deleted: z.boolean(),
  edited: z.boolean(),
  pin: z
    .object({ x: z.number(), y: z.number() })
    .nullable()
    .openapi({ description: 'Share of width/height, 0–1.' }),
  pinNumber: z.number().int().nullable(),
  timeSec: z.number().nullable(),
  timeLabel: z.string().nullable().openapi({ example: '1:05.3' }),
  visibility: z.enum(COMMENT_VISIBILITIES).optional().openapi({ description: 'Team view only.' }),
  author: z.object({
    type: z.enum(['user', 'guest']),
    name: z.string(),
    email: z.string().optional().openapi({ description: 'Team view only.' }),
    verified: z.boolean(),
  }),
  status: z.enum(COMMENT_STATUSES).nullable().openapi({ description: 'Top-level comments only.' }),
  statusLabel: z.string().nullable(),
  resolved: z.object({ by: z.string(), at: z.string(), atIst: z.string() }).nullable(),
  resolutionNote: z.string().optional(),
  statusHistory: z
    .array(
      z.object({
        from: z.enum(COMMENT_STATUSES),
        to: z.enum(COMMENT_STATUSES),
        by: z.string(),
        at: z.string(),
        atIst: z.string(),
        note: z.string(),
      }),
    )
    .optional()
    .openapi({ description: 'Team view only (AC-39.1).' }),
  createdAt: z.string(),
  createdAtIst: z.string(),
  canEdit: z.boolean().openapi({ description: 'Author, within CFG-53, still Open, no decision attached.' }),
  rev: z.number().int(),
});
const CommentSchema = registry.register('Comment', CommentBase.extend({ replies: z.array(CommentBase) }));

const Panel = registry.register(
  'CommentPanel',
  z.object({
    version: z.object({
      id: z.string(),
      number: z.number().int(),
      label: z.string(),
      isCurrent: z.boolean(),
    }),
    counts: z.object({ open: z.number().int(), inProgress: z.number().int(), resolved: z.number().int() }),
    resolvedToggle: Notice.nullable().openapi({ description: 'CM-12 "Show resolved ({n})".' }),
    comments: z.array(CommentSchema),
    earlier: z
      .object({ notice: Notice, comments: z.array(CommentSchema) })
      .nullable()
      .openapi({ description: 'CM-13: open comments from earlier versions (FR-05).' }),
    editWindowMinutes: z.number().int(),
  }),
);
const Changed = z.object({ comment: CommentSchema, notice: Notice });

// ---------- Team ----------

const assetParams = z.object({ slug: z.string(), assetId: z.string() });
const commentParams = z.object({ slug: z.string(), commentId: z.string() });

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/assets/{assetId}/comments',
  tags: teamTags,
  summary:
    'Comments panel for one version (default: the current one). Resolved are hidden unless showResolved=true.',
  security,
  request: { params: assetParams, query: CommentsQuery },
  responses: { 200: { description: 'Panel', ...json(Panel) }, 404: errorResponses[404] },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/assets/{assetId}/comments',
  tags: teamTags,
  summary:
    'Add a comment or reply (P-34): general, pin (images, page 1 of PDFs) or time (videos, optional pin). Visible to client (default) or Team only.',
  security,
  request: { params: assetParams, headers: idempotencyHeader, body: json(AddCommentBody) },
  responses: {
    201: { description: 'Posted', ...json(z.object({ comment: CommentSchema })) },
    400: { ...errorResponses[400], description: 'CM-01, FD-08, CM-06; pin outside 0–1' },
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'PR-02 project archived' },
    422: { ...errorResponses[400], description: "CM-14 can't reply to a deleted comment" },
  },
});

registry.registerPath({
  method: 'patch',
  path: '/w/{slug}/comments/{commentId}',
  tags: teamTags,
  summary: 'Edit my own comment (P-40): text only, within CFG-53 while Open.',
  security,
  request: { params: commentParams, body: json(EditCommentBody) },
  responses: {
    200: { description: 'GEN-11', ...json(Changed) },
    403: { ...errorResponses[403], description: 'Not the author, or a decision comment (BR-40.1)' },
    409: { ...errorResponses[409], description: 'CM-08 outside the window or not Open; GEN-05 stale rev' },
  },
});

registry.registerPath({
  method: 'delete',
  path: '/w/{slug}/comments/{commentId}',
  tags: teamTags,
  summary: 'Delete my own comment (P-40): text becomes CM-09; replies stay.',
  security,
  request: { params: commentParams, body: json(DeleteCommentBody) },
  responses: {
    200: { description: 'CM-09', ...json(Changed) },
    403: errorResponses[403],
    409: { ...errorResponses[409], description: 'CM-08; GEN-05' },
  },
});

registry.registerPath({
  method: 'put',
  path: '/w/{slug}/comments/{commentId}/status',
  tags: teamTags,
  summary: 'Open / In progress / Resolved, with an optional resolution note (P-39). Top-level comments only.',
  security,
  request: { params: commentParams, body: json(CommentStatusBody) },
  responses: {
    200: { description: 'CM-10', ...json(Changed) },
    400: {
      ...errorResponses[400],
      description: 'Any other status (AC-39.2); note over 500 characters (FD-08)',
    },
    409: { ...errorResponses[409], description: 'CM-11 already at that status (FR-06); PR-02' },
  },
});

// ---------- Guest ----------

const guestAsset = z.object({ token: z.string(), assetId: z.string() });
const guestComment = z.object({ token: z.string(), commentId: z.string() });
const Verification = z.object({
  verified: z.boolean(),
  verifiedUntil: z.string().nullable(),
  notice: Notice.nullable(),
  resendAfterSec: z.number().int().optional(),
});

registry.registerPath({
  method: 'get',
  path: '/review/{token}/assets/{assetId}/comments',
  tags: guestTags,
  summary: 'Comments panel for the reviewer: client-visible comments only (AC-34.2); statuses read-only.',
  request: { params: guestAsset, query: CommentsQuery },
  responses: {
    200: { description: 'Panel', ...json(Panel) },
    404: { ...errorResponses[404], description: 'RV-03, RV-08' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/review/{token}/assets/{assetId}/comments',
  tags: guestTags,
  summary: 'Post as the reviewer of this browser (BR-34.1). Older versions allowed when the link shows them.',
  request: { params: guestAsset, headers: idempotencyHeader, body: json(GuestAddCommentBody) },
  responses: {
    201: { description: 'Posted', ...json(z.object({ comment: CommentSchema })) },
    400: { ...errorResponses[400], description: 'CM-01, FD-08, CM-06' },
    401: { ...errorResponses[401], description: 'RV-01 / RV-06' },
    404: { ...errorResponses[404], description: 'RV-03, RV-08' },
    422: { ...errorResponses[400], description: 'CM-14' },
  },
});

registry.registerPath({
  method: 'patch',
  path: '/review/{token}/comments/{commentId}',
  tags: guestTags,
  summary: "Edit the reviewer's own comment (same reviewer session, P-40).",
  request: { params: guestComment, body: json(EditCommentBody) },
  responses: {
    200: { description: 'GEN-11', ...json(Changed) },
    403: errorResponses[403],
    409: errorResponses[409],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/review/{token}/comments/{commentId}',
  tags: guestTags,
  summary: "Delete the reviewer's own comment (CM-09).",
  request: { params: guestComment, body: json(DeleteCommentBody) },
  responses: {
    200: { description: 'CM-09', ...json(Changed) },
    403: errorResponses[403],
    409: errorResponses[409],
  },
});

registry.registerPath({
  method: 'put',
  path: '/review/{token}/comments/{commentId}/status',
  tags: guestTags,
  summary: 'Always refused: guests can see statuses but not change them (AC-39.3).',
  request: { params: guestComment },
  responses: { 403: { ...errorResponses[403], description: 'GEN-03' } },
});

registry.registerPath({
  method: 'post',
  path: '/review/{token}/verification/code',
  tags: guestTags,
  summary: "P-35: send a code to the reviewer's email (DC-02). Same limits as sign-in.",
  request: { params: z.object({ token: z.string() }) },
  responses: {
    200: { description: 'DC-02, or already verified', ...json(Verification) },
    429: { ...errorResponses[429], description: 'AU-05 / AU-06' },
    503: { ...errorResponses[409], description: 'HTTP 503: AU-07 email provider failed' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/review/{token}/verification',
  tags: guestTags,
  summary: 'P-35: check the code; verified on this link for CFG-51 (BR-35.2).',
  request: { params: z.object({ token: z.string() }), body: json(ReviewerCodeBody) },
  responses: {
    200: { description: 'Verified', ...json(Verification) },
    400: { ...errorResponses[400], description: 'FD-15' },
    422: { ...errorResponses[400], description: 'AU-02 wrong, AU-03 expired or used' },
    429: { ...errorResponses[429], description: 'AU-04 too many wrong codes' },
  },
});
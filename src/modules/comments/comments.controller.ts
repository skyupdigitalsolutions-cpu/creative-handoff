// File: src/modules/comments/comments.controller.ts

import type { Request } from 'express';

import { notFound } from '../../errors/http-errors.js';
import { validated } from '../../middleware/validate.js';
import { AssetParams } from '../../shared/schemas/assets.js';
import {
  AddCommentBody,
  CommentParams,
  CommentsQuery,
  CommentStatusBody,
  DeleteCommentBody,
  EditCommentBody,
} from '../../shared/schemas/comments.js';
import { actorFromRequest } from '../audit/audit.service.js';
import { displayName, findUsersByIds } from '../users/user.service.js';

import { addComment, deleteComment, editComment, listComments, setCommentStatus } from './comment.service.js';

function ctx(req: Request) {
  if (!req.workspace || !req.auth || !req.membership) throw notFound('WORKSPACE_NOT_FOUND');
  return { workspaceId: req.workspace.id, userId: req.auth.userId, actor: actorFromRequest(req) };
}

/** Name and email from the account, never from the request (BR-34.1). */
async function me(userId: string) {
  const user = (await findUsersByIds([userId])).get(userId);
  return { name: displayName(user), email: user?.email ?? '' };
}

/** GET /w/:slug/assets/:assetId/comments?versionId=&showResolved= — the Comments panel. */
export const listCommentsHandler = validated(
  { params: AssetParams, query: CommentsQuery },
  async ({ params, query }, req, res) => {
    const c = ctx(req);
    res.json(
      await listComments({
        workspaceId: c.workspaceId,
        assetId: params.assetId,
        versionId: query.versionId,
        showResolved: query.showResolved,
        viewer: { type: 'team', userId: c.userId },
        checkProject: true,
      }),
    );
  },
);

/** POST /w/:slug/assets/:assetId/comments — P-34 (Idempotency-Key: a retry never posts twice). */
export const addCommentHandler = validated(
  { params: AssetParams, body: AddCommentBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    const comment = await addComment({
      workspaceId: c.workspaceId,
      assetId: params.assetId,
      author: { type: 'user', userId: c.userId, ...(await me(c.userId)) },
      comment: body,
      actor: c.actor,
    });
    res.status(201).json({ comment });
  },
);

/** PATCH /w/:slug/comments/:commentId — edit my own comment (P-40). */
export const editCommentHandler = validated(
  { params: CommentParams, body: EditCommentBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    res.json(
      await editComment({
        workspaceId: c.workspaceId,
        commentId: params.commentId,
        rev: body.rev,
        text: body.text,
        editor: { type: 'user', userId: c.userId },
        actor: c.actor,
      }),
    );
  },
);

/** DELETE /w/:slug/comments/:commentId — delete my own comment (P-40, CM-09). */
export const deleteCommentHandler = validated(
  { params: CommentParams, body: DeleteCommentBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    res.json(
      await deleteComment({
        workspaceId: c.workspaceId,
        commentId: params.commentId,
        rev: body.rev,
        editor: { type: 'user', userId: c.userId },
        actor: c.actor,
      }),
    );
  },
);

/** PUT /w/:slug/comments/:commentId/status — Open / In progress / Resolved (P-39). */
export const commentStatusHandler = validated(
  { params: CommentParams, body: CommentStatusBody },
  async ({ params, body }, req, res) => {
    const c = ctx(req);
    res.json(
      await setCommentStatus({
        workspaceId: c.workspaceId,
        commentId: params.commentId,
        status: body.status,
        note: body.note,
        user: { id: c.userId, name: (await me(c.userId)).name },
        actor: c.actor,
      }),
    );
  },
);
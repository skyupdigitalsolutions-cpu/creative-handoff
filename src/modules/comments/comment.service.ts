// File: src/modules/comments/comment.service.ts

import type { ClientSession } from 'mongoose';

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { notFound, revisionConflict } from '../../errors/http-errors.js';
import {
  COMMENT_STATUS_LABELS,
  type CommentStatus,
  type CommentVisibility,
} from '../../shared/enums/index.js';
import { formatMessage, type MessageId, type MessageParams } from '../../shared/messages/index.js';
import { formatIstDateTime } from '../../utils/dates.js';
import {
  findCommentTarget,
  findCurrentVersionId,
  nextPinNumber,
  type CommentTarget,
} from '../assets/asset.service.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { requireReadableProject, requireWritableProject } from '../projects/project.service.js';

import { Comment, type CommentDoc } from './comment.model.js';

/**
 * Comments (P-34), their status (P-39) and editing one's own (P-40), for both the team (in the
 * app) and guests (through a review link). The review-links module checks that a guest may see
 * the asset and version, then calls these functions with the reviewer as author or viewer.
 *
 * Every comment belongs to one version and stays there (FR-05). Team-only comments never leave
 * the server in a guest response (AC-34.2).
 */

const MAX_TEXT = 2000; // FF-05, BR-34.4
const MAX_NOTE = 500; // P-39 step 2

export type CommentAuthor =
  | { type: 'user'; userId: string; name: string; email: string }
  | {
      type: 'guest';
      reviewerSessionId: string;
      reviewLinkId: string;
      name: string;
      email: string;
      verified: boolean;
    };

export type CommentViewer =
  { type: 'team'; userId: string } | { type: 'guest'; reviewerSessionId: string; showOlderVersions: boolean };

/** Who edits or deletes: only the author, in the same account or reviewer session (P-40). */
export type CommentEditor = { type: 'user'; userId: string } | { type: 'guest'; reviewerSessionId: string };

export interface Notice {
  messageId: MessageId;
  message: string;
  params: MessageParams;
}

const notice = (messageId: MessageId, params: MessageParams = {}): Notice => ({
  messageId,
  message: formatMessage(messageId, params),
  params,
});

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

export interface CommentView {
  id: string;
  versionId: string;
  versionNumber: number;
  parentId: string | null;
  /** CM-09 once deleted. Plain text: links are never made clickable (BR-34.3). */
  text: string;
  deleted: boolean;
  edited: boolean;
  pin: { x: number; y: number } | null;
  pinNumber: number | null;
  timeSec: number | null;
  /** m:ss.s */
  timeLabel: string | null;
  /** Team view only ("Team only" label); guests only ever get client-visible comments. */
  visibility?: CommentVisibility;
  author: { type: 'user' | 'guest'; name: string; email?: string; verified: boolean };
  status: CommentStatus | null;
  statusLabel: string | null;
  resolved: { by: string; at: Date; atIst: string } | null;
  /** Team view only. */
  resolutionNote?: string;
  statusHistory?: {
    from: CommentStatus;
    to: CommentStatus;
    by: string;
    at: Date;
    atIst: string;
    note: string;
  }[];
  createdAt: Date;
  createdAtIst: string;
  canEdit: boolean;
  rev: number;
  replies: CommentView[];
}

/** 65.25 → "1:05.3" (P-34 step 1). */
export function formatVideoTime(seconds: number, withTenths = true): string {
  const tenths = Math.round(seconds * 10);
  const m = Math.floor(tenths / 600);
  const s = Math.floor((tenths % 600) / 10);
  const t = tenths % 10;
  return `${m}:${String(s).padStart(2, '0')}${withTenths ? `.${t}` : ''}`;
}

const editWindowSec = () => cfg.get('CFG-53');

function isAuthor(c: CommentDoc, who: CommentEditor | CommentViewer): boolean {
  if (who.type === 'guest')
    return c.author.type === 'guest' && c.author.reviewerSessionId === who.reviewerSessionId;
  return c.author.type === 'user' && c.author.userId === who.userId;
}

/** P-40 preconditions: within CFG-53 of posting, still Open (replies have no status), no decision. */
function withinEditRules(c: CommentDoc, now: Date): boolean {
  if (c.deletedAt || c.decisionId) return false;
  if (c.parentId === null && c.status !== 'open') return false;
  return now.getTime() - c.createdAt.getTime() < editWindowSec() * 1000;
}

function toView(c: CommentDoc, viewer: CommentViewer, now: Date, replies: CommentView[] = []): CommentView {
  const team = viewer.type === 'team';
  const deleted = Boolean(c.deletedAt);
  const status = c.status ?? null;
  return {
    id: c._id,
    versionId: c.versionId,
    versionNumber: c.versionNumber,
    parentId: c.parentId ?? null,
    text: deleted ? formatMessage('CM-09') : c.text,
    deleted,
    edited: Boolean(c.editedAt) && !deleted,
    pin: deleted || !c.pin ? null : { x: c.pin.x, y: c.pin.y },
    pinNumber: deleted ? null : (c.pinNumber ?? null),
    timeSec: deleted ? null : (c.timeSec ?? null),
    timeLabel: deleted || c.timeSec === null || c.timeSec === undefined ? null : formatVideoTime(c.timeSec),
    ...(team ? { visibility: c.visibility } : {}),
    author: {
      type: c.author.type,
      name: c.author.name,
      // Reviewers see each other's names, not their email addresses.
      ...(team ? { email: c.author.email } : {}),
      verified: c.author.verified ?? false,
    },
    status,
    statusLabel: status ? COMMENT_STATUS_LABELS[status] : null,
    resolved:
      status === 'resolved' && c.resolvedAt
        ? { by: c.resolvedByName ?? '', at: c.resolvedAt, atIst: formatIstDateTime(c.resolvedAt) }
        : null,
    ...(team
      ? {
          resolutionNote: c.resolutionNote ?? '',
          statusHistory: (c.statusHistory ?? []).map((h) => ({
            from: h.from,
            to: h.to,
            by: h.byName,
            at: h.at,
            atIst: formatIstDateTime(h.at),
            note: h.note ?? '',
          })),
        }
      : {}),
    createdAt: c.createdAt,
    createdAtIst: formatIstDateTime(c.createdAt),
    canEdit: isAuthor(c, viewer) && withinEditRules(c, now),
    rev: c.rev ?? 0,
    replies,
  };
}

/** Guests never see team-only comments, nor replies under them (AC-34.2). */
const visibleTo = (viewer: CommentViewer) => (c: CommentDoc) =>
  viewer.type === 'team' || c.visibility === 'client';

/** Top-level comments with their replies. A deleted comment stays only to hold its replies. */
function thread(rows: CommentDoc[], viewer: CommentViewer, now: Date): CommentView[] {
  const visible = rows.filter(visibleTo(viewer));
  const tops = visible.filter((c) => !c.parentId);
  const topIds = new Set(tops.map((c) => c._id));
  const byParent = new Map<string, CommentDoc[]>();
  for (const r of visible) {
    if (r.parentId && topIds.has(r.parentId))
      byParent.set(r.parentId, [...(byParent.get(r.parentId) ?? []), r]);
  }
  return tops
    .map((c) => {
      const replies = (byParent.get(c._id) ?? []).map((r) => toView(r, viewer, now));
      return toView(c, viewer, now, replies);
    })
    .filter((v) => !v.deleted || v.replies.length > 0);
}

// ---------------------------------------------------------------------------------------------
// Checks shared by posting and editing
// ---------------------------------------------------------------------------------------------

function fieldError(field: string, messageId: MessageId, params: MessageParams = {}, status = 400): AppError {
  return new AppError({
    status,
    code: 'VALIDATION_FAILED',
    messageId: 'GEN-09',
    params: { n: 1 },
    fields: [{ field, messageId, params }],
  });
}

const badMarker = (field: string) => fieldError(field, 'GEN-09', { n: 1 });

/** CM-01 / FD-08 with the character count (P-34 validation). */
function checkText(raw: string): string {
  const text = raw.trim();
  if (!text) throw fieldError('text', 'CM-01');
  const count = [...text].length;
  if (count > MAX_TEXT) throw fieldError('text', 'FD-08', { Field: 'Comment', max: MAX_TEXT, count });
  // Control characters (G-22); line breaks and tabs are fine.
  if (/[\p{Cc}]/u.test(text.replace(/[\n\r\t]/g, ''))) {
    throw fieldError('text', 'FD-30', { Field: 'Comment', chars: 'control characters' });
  }
  return text;
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/**
 * Pins on images, page 1 of PDFs and video frames; times on videos only (P-34 step 1).
 * A pin on a video needs a time. Files without a preview take general comments only.
 */
function checkMarkers(
  target: CommentTarget,
  pin: { x: number; y: number } | null | undefined,
  timeSec: number | null | undefined,
): { pin: { x: number; y: number } | null; timeSec: number | null } {
  const kind = target.version.kind;
  const hasTime = timeSec !== null && timeSec !== undefined;
  if (pin && (pin.x < 0 || pin.x > 1 || pin.y < 0 || pin.y > 1)) throw badMarker('pin');
  if (hasTime && kind !== 'video') throw badMarker('timeSec');
  if (pin && (kind === 'source' || (kind === 'video' && !hasTime))) throw badMarker('pin');
  let time: number | null = null;
  if (hasTime) {
    const duration = target.version.durationSec;
    if (timeSec < 0 || (duration !== null && timeSec > duration)) {
      throw fieldError('timeSec', 'CM-06', { duration: formatVideoTime(duration ?? 0, false) });
    }
    time = round(timeSec, 1);
  }
  return { pin: pin ? { x: round(pin.x, 4), y: round(pin.y, 4) } : null, timeSec: time };
}

/** The asset must be Active; the team also needs an Active project (PR-02 when Archived). */
async function loadTarget(
  workspaceId: string,
  assetId: string,
  versionId: string,
  options: { forTeam: boolean; writable: boolean },
): Promise<CommentTarget> {
  const target = await findCommentTarget(workspaceId, assetId, versionId);
  if (!target || target.assetState !== 'active') throw notFound('ASSET_NOT_FOUND');
  if (options.forTeam) {
    if (options.writable) await requireWritableProject(workspaceId, target.projectId);
    else await requireReadableProject(workspaceId, target.projectId);
  }
  return target;
}

// ---------------------------------------------------------------------------------------------
// P-34 Add a comment or reply
// ---------------------------------------------------------------------------------------------

export interface NewComment {
  versionId: string;
  text: string;
  pin?: { x: number; y: number } | null | undefined;
  timeSec?: number | null | undefined;
  parentId?: string | null | undefined;
  visibility?: CommentVisibility | undefined;
}

export async function addComment(input: {
  workspaceId: string;
  assetId: string;
  author: CommentAuthor;
  comment: NewComment;
  actor: AuditActor;
}): Promise<CommentView> {
  const { workspaceId, assetId, author, comment } = input;
  const target = await loadTarget(workspaceId, assetId, comment.versionId, {
    forTeam: author.type === 'user',
    writable: true,
  });
  // Only versions people can see take comments.
  if (!target.version.viewable) throw notFound('VERSION_NOT_FOUND');
  const text = checkText(comment.text);

  // Replies: one level deep, on the same version, never under a deleted comment (CM-14).
  let parent: CommentDoc | null = null;
  if (comment.parentId) {
    parent = await Comment.findOne({
      workspaceId,
      _id: comment.parentId,
      assetId,
      versionId: target.version.id,
    }).lean();
    const usable =
      parent &&
      !parent.parentId &&
      !parent.deletedAt &&
      (author.type === 'user' || parent.visibility === 'client');
    if (!usable) {
      throw new AppError({ status: 422, code: 'REPLY_NOT_ALLOWED', messageId: 'CM-14', field: 'parentId' });
    }
  }
  // Replies are text only; markers belong to the comment they answer.
  const markers = parent ? { pin: null, timeSec: null } : checkMarkers(target, comment.pin, comment.timeSec);

  // Guests always post client-visible comments; a reply under a team-only comment is team-only.
  const visibility: CommentVisibility =
    author.type === 'guest'
      ? 'client'
      : parent?.visibility === 'team'
        ? 'team'
        : (comment.visibility ?? 'client');

  const created = await withTransaction(async (session) => {
    const pinNumber = markers.pin ? await nextPinNumber(workspaceId, target.version.id, session) : null;
    const [row] = await Comment.create(
      [
        {
          workspaceId,
          projectId: target.projectId,
          assetId,
          versionId: target.version.id,
          versionNumber: target.version.number,
          parentId: parent?._id ?? null,
          text,
          pin: markers.pin,
          pinNumber,
          timeSec: markers.timeSec,
          visibility,
          author:
            author.type === 'user'
              ? {
                  type: 'user',
                  userId: author.userId,
                  name: author.name,
                  email: author.email,
                  verified: true,
                }
              : {
                  type: 'guest',
                  reviewerSessionId: author.reviewerSessionId,
                  reviewLinkId: author.reviewLinkId,
                  name: author.name,
                  email: author.email,
                  verified: author.verified,
                },
          status: parent ? null : 'open',
        },
      ],
      { session },
    );
    if (!row) throw new Error('Comment was not created');
    await recordAudit(
      author.type === 'guest' ? { ...input.actor, actorId: author.reviewerSessionId } : input.actor,
      {
        action: 'COMMENT_ADDED',
        workspaceId,
        entityType: 'comment',
        entityId: row._id,
        metadata: {
          assetId,
          versionId: target.version.id,
          projectId: target.projectId,
          parentId: parent?._id ?? null,
          visibility,
          marker: markers.pin ? 'pin' : markers.timeSec !== null ? 'time' : 'general',
          text: text.slice(0, 140),
          ...(author.type === 'guest'
            ? { reviewerName: author.name, reviewerEmail: author.email, reviewLinkId: author.reviewLinkId }
            : {}),
        },
      },
      session,
    );
    // Week 4 (P-50): a guest comment notifies the uploader and the link creator (CFG-66 grouping).
    return row.toObject<CommentDoc>();
  });

  const viewer: CommentViewer =
    author.type === 'user'
      ? { type: 'team', userId: author.userId }
      : { type: 'guest', reviewerSessionId: author.reviewerSessionId, showOlderVersions: false };
  return toView(created, viewer, new Date());
}

// ---------------------------------------------------------------------------------------------
// The Comments panel (P-34 success, P-39 step 4)
// ---------------------------------------------------------------------------------------------

export interface CommentPanel {
  version: { id: string; number: number; label: string; isCurrent: boolean };
  counts: { open: number; inProgress: number; resolved: number };
  /** CM-12: Resolved comments are hidden unless asked for. */
  resolvedToggle: Notice | null;
  comments: CommentView[];
  /** CM-13: open comments from earlier versions, shown in their own section (FR-05). */
  earlier: { notice: Notice; comments: CommentView[] } | null;
  editWindowMinutes: number;
}

export async function listComments(input: {
  workspaceId: string;
  assetId: string;
  /** Leave out for the current version. */
  versionId?: string | undefined;
  viewer: CommentViewer;
  showResolved?: boolean | undefined;
  /** Team: the asset must be Active and its project readable. Guests: checked by the caller. */
  checkProject: boolean;
}): Promise<CommentPanel> {
  const { workspaceId, assetId, viewer } = input;
  const versionId = input.versionId ?? (await findCurrentVersionId(workspaceId, assetId));
  if (!versionId) throw notFound('VERSION_NOT_FOUND');
  const target = await loadTarget(workspaceId, assetId, versionId, {
    forTeam: input.checkProject,
    writable: false,
  });
  const now = new Date();

  const rows = (await Comment.find({ workspaceId, assetId, versionId: target.version.id })
    .sort({ createdAt: 1, _id: 1 })
    .lean()) as CommentDoc[];
  const all = thread(rows, viewer, now);
  const live = all.filter((c) => !c.deleted);
  const counts = {
    open: live.filter((c) => c.status === 'open').length,
    inProgress: live.filter((c) => c.status === 'in_progress').length,
    resolved: live.filter((c) => c.status === 'resolved').length,
  };
  const comments = input.showResolved ? all : all.filter((c) => c.status !== 'resolved');

  // Earlier versions' comments still waiting for an answer (Open or In progress).
  let earlier: CommentPanel['earlier'] = null;
  const showEarlier = viewer.type === 'team' || viewer.showOlderVersions;
  if (showEarlier && target.version.number > 1) {
    const older = (await Comment.find({
      workspaceId,
      assetId,
      parentId: null,
      deletedAt: null,
      status: { $in: ['open', 'in_progress'] },
      versionNumber: { $lt: target.version.number },
      ...(viewer.type === 'guest' ? { visibility: 'client' } : {}),
    })
      .sort({ versionNumber: -1, createdAt: 1 })
      .lean()) as CommentDoc[];
    if (older.length > 0) {
      const replies = (await Comment.find({
        workspaceId,
        parentId: { $in: older.map((c) => c._id) },
      })
        .sort({ createdAt: 1 })
        .lean()) as CommentDoc[];
      earlier = {
        notice: notice('CM-13', { n: older.length }),
        comments: thread([...older, ...replies], viewer, now),
      };
    }
  }

  return {
    version: {
      id: target.version.id,
      number: target.version.number,
      label: `V${target.version.number}`,
      isCurrent: target.current?.id === target.version.id,
    },
    counts,
    resolvedToggle: counts.resolved > 0 ? notice('CM-12', { n: counts.resolved }) : null,
    comments,
    earlier,
    editWindowMinutes: Math.round(editWindowSec() / 60),
  };
}

// ---------------------------------------------------------------------------------------------
// P-39 Update a comment's status
// ---------------------------------------------------------------------------------------------

function lastSetBy(c: CommentDoc, status: CommentStatus): string {
  const entry = [...(c.statusHistory ?? [])].reverse().find((h) => h.to === status);
  return entry?.byName ?? c.author.name;
}

export async function setCommentStatus(input: {
  workspaceId: string;
  commentId: string;
  status: CommentStatus;
  note?: string | undefined;
  user: { id: string; name: string };
  actor: AuditActor;
}): Promise<{ comment: CommentView; notice: Notice }> {
  const { workspaceId, status } = input;
  const note = status === 'resolved' ? (input.note ?? '').trim() : '';
  if ([...note].length > MAX_NOTE) {
    throw fieldError('note', 'FD-08', { Field: 'Resolution note', max: MAX_NOTE, count: [...note].length });
  }

  // A few tries: if someone else changes the status between our read and write, decide again.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const c = (await Comment.findOne({ workspaceId, _id: input.commentId }).lean()) as CommentDoc | null;
    if (!c || c.deletedAt) throw notFound('COMMENT_NOT_FOUND');
    // Replies have no status (P-39 limitations).
    if (c.parentId) throw fieldError('status', 'GEN-09', { n: 1 });
    await loadTarget(workspaceId, c.assetId, c.versionId, { forTeam: true, writable: true });

    // BR-39.3 / FR-06: the same status again adds no history; someone else got there first.
    if (c.status === status) {
      throw new AppError({
        status: 409,
        code: 'COMMENT_STATUS_UNCHANGED',
        messageId: 'CM-11',
        params: { status: COMMENT_STATUS_LABELS[status], name: lastSetBy(c, status) },
      });
    }

    const now = new Date();
    const updated = await withTransaction(async (session) => {
      const row = (await Comment.findOneAndUpdate(
        { workspaceId, _id: c._id, status: c.status, deletedAt: null },
        {
          $set: {
            status,
            ...(status === 'resolved'
              ? {
                  resolvedBy: input.user.id,
                  resolvedByName: input.user.name,
                  resolvedAt: now,
                  resolutionNote: note,
                }
              : { resolvedBy: null, resolvedByName: null, resolvedAt: null, resolutionNote: '' }),
          },
          $push: {
            statusHistory: {
              from: c.status,
              to: status,
              byId: input.user.id,
              byName: input.user.name,
              at: now,
              note,
            },
          },
        },
        { returnDocument: 'after', session },
      ).lean()) as CommentDoc | null;
      if (!row) return null;
      await recordAudit(
        input.actor,
        {
          action: 'COMMENT_STATUS_CHANGED',
          workspaceId,
          entityType: 'comment',
          entityId: c._id,
          metadata: {
            assetId: c.assetId,
            versionId: c.versionId,
            projectId: c.projectId,
            from: c.status,
            to: status,
            note,
          },
        },
        session,
      );
      return row;
    });
    if (updated) {
      return {
        comment: toView(updated, { type: 'team', userId: input.user.id }, now),
        notice: notice('CM-10', { status: COMMENT_STATUS_LABELS[status] }),
      };
    }
  }
  throw new AppError({ status: 409, code: 'COMMENT_BUSY', messageId: 'GEN-01' });
}

// ---------------------------------------------------------------------------------------------
// P-40 Edit or delete my own comment
// ---------------------------------------------------------------------------------------------

/** Where a comment is, so the guest side can check the reviewer may still see it. */
export async function findCommentPlace(
  workspaceId: string,
  commentId: string,
): Promise<{ assetId: string; versionId: string } | null> {
  const c = await Comment.findOne({ workspaceId, _id: commentId })
    .select({ assetId: 1, versionId: 1 })
    .lean();
  return c ? { assetId: c.assetId, versionId: c.versionId } : null;
}

async function loadOwnComment(
  workspaceId: string,
  commentId: string,
  editor: CommentEditor,
): Promise<CommentDoc> {
  const c = (await Comment.findOne({ workspaceId, _id: commentId }).lean()) as CommentDoc | null;
  if (!c || c.deletedAt) throw notFound('COMMENT_NOT_FOUND');
  // Owners and Admins can't change other people's comments in the MVP (P-40, to confirm).
  if (!isAuthor(c, editor) || c.decisionId) {
    throw new AppError({ status: 403, code: 'NOT_COMMENT_AUTHOR', messageId: 'GEN-03' });
  }
  if (!withinEditRules(c, new Date())) {
    throw new AppError({
      status: 409,
      code: 'COMMENT_LOCKED',
      messageId: 'CM-08',
      params: { minutes: Math.round(editWindowSec() / 60) },
    });
  }
  await loadTarget(workspaceId, c.assetId, c.versionId, { forTeam: editor.type === 'user', writable: true });
  return c;
}

const viewerOf = (editor: CommentEditor): CommentViewer =>
  editor.type === 'user'
    ? { type: 'team', userId: editor.userId }
    : { type: 'guest', reviewerSessionId: editor.reviewerSessionId, showOlderVersions: false };

async function writeOwn(
  c: CommentDoc,
  rev: number,
  set: Record<string, unknown>,
  audit: { action: 'COMMENT_EDITED' | 'COMMENT_DELETED'; metadata: Record<string, unknown> },
  editor: CommentEditor,
  actor: AuditActor,
): Promise<CommentDoc> {
  return withTransaction(async (session: ClientSession) => {
    const row = (await Comment.findOneAndUpdate(
      { workspaceId: c.workspaceId, _id: c._id, rev, deletedAt: null },
      { $set: set },
      { returnDocument: 'after', session },
    ).lean()) as CommentDoc | null;
    if (!row) {
      const latest = await Comment.findOne({ workspaceId: c.workspaceId, _id: c._id }).lean();
      throw revisionConflict({
        name: c.author.name,
        time: formatIstDateTime(latest?.updatedAt ?? new Date()),
      });
    }
    await recordAudit(
      editor.type === 'guest' ? { ...actor, actorId: editor.reviewerSessionId } : actor,
      {
        action: audit.action,
        workspaceId: c.workspaceId,
        entityType: 'comment',
        entityId: c._id,
        metadata: { assetId: c.assetId, versionId: c.versionId, projectId: c.projectId, ...audit.metadata },
      },
      session,
    );
    return row;
  });
}

export async function editComment(input: {
  workspaceId: string;
  commentId: string;
  rev: number;
  text: string;
  editor: CommentEditor;
  actor: AuditActor;
}): Promise<{ comment: CommentView; notice: Notice }> {
  const c = await loadOwnComment(input.workspaceId, input.commentId, input.editor);
  const text = checkText(input.text);
  const row =
    text === c.text
      ? c
      : await writeOwn(
          c,
          input.rev,
          { text, editedAt: new Date() },
          // The old text is kept for investigation (P-40).
          { action: 'COMMENT_EDITED', metadata: { oldText: c.text, newText: text } },
          input.editor,
          input.actor,
        );
  return { comment: toView(row, viewerOf(input.editor), new Date()), notice: notice('GEN-11') };
}

export async function deleteComment(input: {
  workspaceId: string;
  commentId: string;
  rev: number;
  editor: CommentEditor;
  actor: AuditActor;
}): Promise<{ comment: CommentView; notice: Notice }> {
  const c = await loadOwnComment(input.workspaceId, input.commentId, input.editor);
  const row = await writeOwn(
    c,
    input.rev,
    { text: '', deletedAt: new Date() },
    { action: 'COMMENT_DELETED', metadata: { oldText: c.text } },
    input.editor,
    input.actor,
  );
  return { comment: toView(row, viewerOf(input.editor), new Date()), notice: notice('CM-09') };
}

// ---------------------------------------------------------------------------------------------
// Clean-up
// ---------------------------------------------------------------------------------------------

/** Purging an asset removes its comments too (P-28 step 4). */
export async function deleteCommentsOfAsset(
  workspaceId: string,
  assetId: string,
  session: ClientSession,
): Promise<number> {
  const result = await Comment.deleteMany({ workspaceId, assetId }, { session });
  return result.deletedCount;
}
// File: src/modules/tags/tag.service.ts

import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { notFound } from '../../errors/http-errors.js';
import { countAssetsByTag, removeTagFromAssets } from '../assets/asset.service.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';

import { Tag } from './tag.model.js';

/**
 * Workspace tags (P-18). Usage counts every asset using the tag (including assets in Trash);
 * deleting a tag removes it from those assets. `findOrCreateTags` is what tagging uses (P-25, P-27).
 */

export interface TagView {
  id: string;
  name: string;
  /** Number of assets using the tag (PR-13 dialog). */
  usage: number;
}

const nameTaken = (name: string) =>
  new AppError({
    status: 409,
    code: 'TAG_NAME_TAKEN',
    messageId: 'FD-28',
    field: 'name',
    params: { item: 'tag', value: name },
  });

const isDuplicateKey = (error: unknown) => (error as { code?: number }).code === 11000;

export async function listTags(workspaceId: string): Promise<TagView[]> {
  const [rows, usage] = await Promise.all([
    Tag.find({ workspaceId }).sort({ name: 1 }).lean(),
    countAssetsByTag(workspaceId),
  ]);
  return rows.map((t) => ({ id: t._id, name: t.name, usage: usage.get(t._id) ?? 0 }));
}

export async function createTag(input: {
  workspaceId: string;
  userId: string;
  name: string;
  actor: AuditActor;
}): Promise<TagView> {
  try {
    const tag = await withTransaction(async (session) => {
      const [created] = await Tag.create(
        [{ workspaceId: input.workspaceId, name: input.name, createdBy: input.userId }],
        { session },
      );
      if (!created) throw new Error('Tag was not created');
      await recordAudit(
        input.actor,
        {
          action: 'TAG_CREATED',
          workspaceId: input.workspaceId,
          entityType: 'tag',
          entityId: created._id,
          metadata: { name: created.name },
        },
        session,
      );
      return created;
    });
    return { id: tag._id, name: tag.name, usage: 0 };
  } catch (error) {
    if (isDuplicateKey(error)) throw nameTaken(input.name);
    throw error;
  }
}

/** Renaming changes every asset at once, because assets store tag IDs (BR-18.2). */
export async function renameTag(input: {
  workspaceId: string;
  tagId: string;
  name: string;
  actor: AuditActor;
}): Promise<TagView> {
  const current = await Tag.findOne({ workspaceId: input.workspaceId, _id: input.tagId }).lean();
  if (!current) throw notFound('TAG_NOT_FOUND');
  const usage = (await countAssetsByTag(input.workspaceId)).get(current._id) ?? 0;
  if (current.name === input.name) return { id: current._id, name: current.name, usage };
  try {
    await withTransaction(async (session) => {
      await Tag.updateOne(
        { workspaceId: input.workspaceId, _id: current._id },
        { $set: { name: input.name } },
        { session },
      );
      await recordAudit(
        input.actor,
        {
          action: 'TAG_RENAMED',
          workspaceId: input.workspaceId,
          entityType: 'tag',
          entityId: current._id,
          metadata: { from: current.name, to: input.name },
        },
        session,
      );
    });
  } catch (error) {
    if (isDuplicateKey(error)) throw nameTaken(input.name);
    throw error;
  }
  return { id: current._id, name: input.name, usage };
}

/** Delete (after the PR-13 confirmation in the UI); the tag is removed from every asset. */
export async function deleteTag(input: {
  workspaceId: string;
  tagId: string;
  actor: AuditActor;
}): Promise<void> {
  await withTransaction(async (session) => {
    const tag = await Tag.findOneAndDelete(
      { workspaceId: input.workspaceId, _id: input.tagId },
      { session },
    ).lean();
    if (!tag) throw notFound('TAG_NOT_FOUND');
    await removeTagFromAssets(input.workspaceId, tag._id, session);
    await recordAudit(
      input.actor,
      {
        action: 'TAG_DELETED',
        workspaceId: input.workspaceId,
        entityType: 'tag',
        entityId: tag._id,
        metadata: { name: tag.name },
      },
      session,
    );
  });
}

/** For asset tagging (P-25, P-27): returns tag IDs, creating any names that don't exist yet. */
export async function findOrCreateTags(
  workspaceId: string,
  userId: string,
  names: string[],
): Promise<string[]> {
  const unique = [...new Set(names)];
  const ids: string[] = [];
  for (const name of unique) {
    const tag = await Tag.findOneAndUpdate(
      { workspaceId, name },
      { $setOnInsert: { workspaceId, name, createdBy: userId } },
      { upsert: true, returnDocument: 'after' },
    ).lean();
    if (tag) ids.push(tag._id);
  }
  return ids;
}

/** Tag names by ID, for asset cards (P-24). */
export async function findTagsByIds(workspaceId: string, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await Tag.find({ workspaceId, _id: { $in: [...new Set(ids)] } })
    .select({ name: 1 })
    .lean();
  return new Map(rows.map((t) => [t._id, t.name]));
}

/** IDs of tags whose name contains the search text (library search, P-24 step 3). */
export async function findTagIdsMatching(workspaceId: string, pattern: RegExp): Promise<string[]> {
  const rows = await Tag.find({ workspaceId, name: pattern }).select({ _id: 1 }).limit(500).lean();
  return rows.map((t) => t._id);
}

/** IDs of existing tags with these names; unknown names are ignored (removing tags, P-27). */
export async function findTagIdsByNames(workspaceId: string, names: string[]): Promise<string[]> {
  if (names.length === 0) return [];
  const rows = await Tag.find({ workspaceId, name: { $in: [...new Set(names)] } })
    .select({ _id: 1 })
    .lean();
  return rows.map((t) => t._id);
}
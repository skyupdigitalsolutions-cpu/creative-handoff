// File: src/modules/history/history.service.ts

import { notFound } from '../../errors/http-errors.js';
import { logger } from '../../lib/logger.js';
import {
  HISTORY_EVENT_TYPES,
  type HistoryEventType,
  type ProcessingState,
  type ReviewState,
  type Role,
} from '../../shared/enums/index.js';
import { formatIstDate, formatIstDateTime } from '../../utils/dates.js';
import { decodeCursor, encodeCursor, pageSize } from '../../utils/pagination.js';
import { RESET_FIELD_LABELS } from '../assets/asset-details.rules.js';
import { getHistorySubject, type HistorySubject } from '../assets/asset.service.js';
import type { AuditAction } from '../audit/audit.actions.js';
import { findAuditPage, type AuditRecord } from '../audit/audit.service.js';
import { findProjectBrief } from '../projects/project.service.js';
import { findReviewLinkNames } from '../review-links/review-link-state.service.js';
import { displayName, findUsersByIds, type UserBrief } from '../users/user.service.js';

/**
 * Asset history (P-42). Read only from immutable records: versions and audit records
 * (BR-42.1); comments and decisions add their own audit records when those modules record them.
 * Times are shown in IST (BR-42.2).
 */

/** Which audit actions make up each event type on the History tab (P-42 step 2). */
const TYPE_ACTIONS: Record<HistoryEventType, AuditAction[]> = {
  version_uploaded: ['ASSET_UPLOADED', 'VERSION_UPLOADED'],
  version_current: ['VERSION_BECAME_CURRENT'],
  processing: ['FILE_BLOCKED', 'SCAN_FAILED'],
  review_link: ['REVIEW_LINK_CREATED', 'REVIEW_LINK_UPDATED', 'REVIEW_LINK_REVOKED'],
  comment: ['COMMENT_ADDED'],
  comment_status: ['COMMENT_STATUS_CHANGED'],
  decision: ['DECISION_APPROVED', 'DECISION_CHANGES_REQUESTED', 'DECISION_RECORDED_ON_BEHALF'],
  details_reset: ['DETAILS_CHANGED_AFTER_APPROVAL'],
  utm_saved: ['UTM_SAVED'],
};

const TYPE_OF = new Map<AuditAction, HistoryEventType>(
  HISTORY_EVENT_TYPES.flatMap((type) => TYPE_ACTIONS[type].map((action) => [action, type] as const)),
);

export interface HistoryVersion {
  id: string;
  number: number;
  label: string;
  fileName: string;
  sizeBytes: number;
  processingState: ProcessingState;
  reviewState: ReviewState;
  isCurrent: boolean;
  isSuperseded: boolean;
  uploadedBy: { id: string; name: string };
  createdAt: Date;
  createdAtIst: string;
}

export interface HistoryEvent {
  id: string;
  type: HistoryEventType;
  action: AuditAction;
  at: Date;
  atIst: string;
  version: { id: string; number: number | null; label: string | null } | null;
  actor: { type: AuditRecord['actorType']; id: string | null; name: string };
  data: Record<string, unknown>;
}

export interface AssetHistory {
  asset: { id: string; name: string; state: 'active' | 'in_trash' };
  versions: HistoryVersion[];
  events: HistoryEvent[];
  nextCursor: string | null;
  /** HI-01 when there is nothing to show on the first page. */
  empty: boolean;
  /** Part of the history could not be read (BP-17): the page shows GEN-99 for that part. */
  partial: boolean;
}

/** Owner and Admin also see history of assets in Trash (or in a project in Trash). */
async function loadSubject(workspaceId: string, assetId: string, role: Role): Promise<HistorySubject> {
  const subject = await getHistorySubject(workspaceId, assetId);
  if (!subject) throw notFound('ASSET_NOT_FOUND');
  const project = await findProjectBrief(workspaceId, subject.asset.projectId);
  if (!project) throw notFound('ASSET_NOT_FOUND');
  const visibleToAll = subject.asset.state === 'active' && project.state !== 'in_trash';
  if (!visibleToAll && role !== 'owner' && role !== 'admin') throw notFound('ASSET_NOT_FOUND');
  return subject;
}

/** The $or clauses that find this asset's records of the chosen types. */
function clausesFor(subject: HistorySubject, types: readonly HistoryEventType[]): Record<string, unknown>[] {
  const assetId = subject.asset.id;
  const assetActions = types.filter((t) => t !== 'review_link').flatMap((t) => TYPE_ACTIONS[t]);
  const clauses: Record<string, unknown>[] = [];
  if (assetActions.length > 0) {
    const action = { $in: assetActions };
    clauses.push({ entityType: 'asset', entityId: assetId, action }, { 'metadata.assetId': assetId, action });
  }
  if (types.includes('review_link')) {
    // Added to or removed from a review link (P-42 step 2). A Whole-project link covers every asset.
    const inProject = { 'metadata.projectId': subject.asset.projectId };
    const created = ['REVIEW_LINK_CREATED', 'REVIEW_LINK_REVOKED'];
    clauses.push(
      { ...inProject, action: { $in: created }, 'metadata.targetType': 'project' },
      { ...inProject, action: { $in: created }, 'metadata.assetIds': assetId },
      { ...inProject, action: 'REVIEW_LINK_UPDATED', 'metadata.addedAssetIds': assetId },
      { ...inProject, action: 'REVIEW_LINK_UPDATED', 'metadata.removedAssetIds': assetId },
    );
  }
  return clauses;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);

function versionIdOf(record: AuditRecord): string | null {
  return str(record.metadata.versionId) ?? (record.entityType === 'asset_version' ? record.entityId : null);
}

/** What the History tab shows for one record; the client words it from these fields. */
function dataFor(
  record: AuditRecord,
  type: HistoryEventType,
  subject: HistorySubject,
  linkNames: Map<string, string>,
): Record<string, unknown> {
  const m = record.metadata;
  const version = subject.versions.find((v) => v.id === versionIdOf(record));
  switch (type) {
    case 'version_uploaded':
      return {
        fileName: str(m.fileName) ?? version?.fileName ?? null,
        sizeBytes: num(m.sizeBytes) ?? version?.sizeBytes ?? null,
      };
    case 'version_current':
      return { previousNumber: num(m.previousNumber) };
    case 'processing':
      return record.action === 'FILE_BLOCKED'
        ? { result: 'blocked', fileName: str(m.fileName), threat: str(m.threat) }
        : { result: 'scan_failed', fileName: str(m.fileName) };
    case 'review_link': {
      const linkId = record.entityId;
      const removed =
        record.action === 'REVIEW_LINK_REVOKED' ||
        (record.action === 'REVIEW_LINK_UPDATED' &&
          Array.isArray(m.removedAssetIds) &&
          m.removedAssetIds.includes(subject.asset.id));
      return {
        change: removed ? 'removed' : 'added',
        reason: record.action === 'REVIEW_LINK_REVOKED' ? 'revoked' : null,
        link: { id: linkId, name: (linkId && linkNames.get(linkId)) ?? str(m.name) ?? '' },
      };
    }
    case 'details_reset': {
      const fields = Array.isArray(m.fields) ? (m.fields as string[]) : [];
      const labels = fields.map((f) => RESET_FIELD_LABELS[f as keyof typeof RESET_FIELD_LABELS] ?? f);
      return { fields: [...new Set(labels)], newState: str(m.newState) };
    }
    case 'utm_saved':
      return {
        values: m.to ?? null,
        finalUrl: str(m.finalUrl),
        source: str(m.source) ?? 'utm_builder',
      };
    case 'comment':
      // Grouped per day on the History tab (P-42 step 2); each entry expands to these.
      return {
        commentId: record.entityId,
        day: formatIstDate(record.createdAt),
        text: str(m.text) ?? '',
        isReply: Boolean(m.parentId),
        visibility: str(m.visibility) ?? 'client',
        marker: str(m.marker) ?? 'general',
      };
    case 'comment_status':
      return { commentId: record.entityId, from: str(m.from), to: str(m.to), note: str(m.note) ?? '' };
    default:
      // Decisions: their module decides what to show (Week 3 Day 4).
      return { ...m };
  }
}

export async function getAssetHistory(input: {
  workspaceId: string;
  assetId: string;
  role: Role;
  versionId?: string | undefined;
  types?: HistoryEventType[] | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}): Promise<AssetHistory> {
  const subject = await loadSubject(input.workspaceId, input.assetId, input.role);
  if (input.versionId && !subject.versions.some((v) => v.id === input.versionId)) {
    throw notFound('VERSION_NOT_FOUND');
  }
  const types = input.types?.length ? input.types : HISTORY_EVENT_TYPES;
  const limit = pageSize(input.limit);
  const cursor = decodeCursor(input.cursor);

  const records = await findAuditPage({
    workspaceId: input.workspaceId,
    anyOf: clausesFor(subject, types),
    and: input.versionId
      ? [
          {
            $or: [
              { 'metadata.versionId': input.versionId },
              { entityType: 'asset_version', entityId: input.versionId },
            ],
          },
        ]
      : [],
    // Records of a project's links from before the asset existed are not about this asset.
    since: new Date(subject.asset.createdAt.getTime() - 1000),
    before: cursor ? { createdAt: new Date(cursor.value), id: cursor.id } : null,
    limit: limit + 1,
  });
  const page = records.slice(0, limit);

  // Names are looked up separately: if that fails the page still shows the events (BP-17).
  let partial = false;
  let users = new Map<string, UserBrief>();
  let linkNames = new Map<string, string>();
  try {
    const userIds = [
      ...subject.versions.map((v) => v.uploadedBy),
      ...page.filter((r) => r.actorType === 'user' && r.actorId).map((r) => r.actorId!),
    ];
    const linkIds = page.filter((r) => r.entityType === 'review_link' && r.entityId).map((r) => r.entityId!);
    [users, linkNames] = await Promise.all([
      findUsersByIds([...new Set(userIds)]),
      findReviewLinkNames(input.workspaceId, linkIds),
    ]);
  } catch (error) {
    partial = true;
    logger.error({ err: error, assetId: input.assetId }, 'Asset history incomplete: names could not be read');
  }

  const current = subject.versions.find((v) => v.id === subject.asset.currentVersionId) ?? null;
  const byId = new Map(subject.versions.map((v) => [v.id, v]));
  const actorName = (r: AuditRecord) => {
    if (r.actorType === 'system') return 'System';
    if (r.actorType === 'guest') return str(r.metadata.reviewerName) ?? 'Reviewer';
    return r.actorId ? displayName(users.get(r.actorId)) : 'Unknown';
  };

  const events: HistoryEvent[] = [];
  for (const record of page) {
    const type = TYPE_OF.get(record.action);
    if (!type) continue;
    try {
      const versionId = versionIdOf(record);
      const version = versionId ? byId.get(versionId) : undefined;
      const number = version?.number ?? num(record.metadata.number);
      events.push({
        id: record.id,
        type,
        action: record.action,
        at: record.createdAt,
        atIst: formatIstDateTime(record.createdAt),
        version: versionId ? { id: versionId, number, label: number ? `V${number}` : null } : null,
        actor: { type: record.actorType, id: record.actorId, name: actorName(record) },
        data: dataFor(record, type, subject, linkNames),
      });
    } catch (error) {
      // A damaged record is skipped and reported, never shown half-made (BP-17).
      partial = true;
      logger.error({ err: error, auditId: record.id }, 'Asset history incomplete: record could not be read');
    }
  }

  const last = page.at(-1);
  return {
    asset: { id: subject.asset.id, name: subject.asset.name, state: subject.asset.state },
    versions: subject.versions.map((v) => ({
      id: v.id,
      number: v.number,
      label: `V${v.number}`,
      fileName: v.fileName,
      sizeBytes: v.sizeBytes,
      processingState: v.processingState,
      reviewState: v.reviewState,
      isCurrent: v.id === current?.id,
      isSuperseded: Boolean(current && v.number < current.number),
      uploadedBy: { id: v.uploadedBy, name: displayName(users.get(v.uploadedBy)) },
      createdAt: v.createdAt,
      createdAtIst: formatIstDateTime(v.createdAt),
    })),
    events,
    nextCursor: records.length > limit && last ? encodeCursor(last.createdAt, last.id) : null,
    empty: !cursor && events.length === 0,
    partial,
  };
}
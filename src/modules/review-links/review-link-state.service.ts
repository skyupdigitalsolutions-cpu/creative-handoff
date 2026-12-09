// File: src/modules/review-links/review-link-state.service.ts

import type { ClientSession } from 'mongoose';

import { logger } from '../../lib/logger.js';
import type { ReviewLinkState } from '../../shared/enums/index.js';
import { applyReviewCoverage } from '../assets/asset.service.js';

import { ReviewLink, type ReviewLinkDoc } from './review-link.model.js';

/**
 * Link states that other modules change (§4.8) and the "In review" coverage they drive (§4.7).
 * Kept apart from the team and guest services so projects and asset processing can call it
 * without importing those.
 */

/** Active, unless the expiry has passed (shown as Expired at once, §4.8). */
export function effectiveLinkState(
  link: Pick<ReviewLinkDoc, 'state' | 'expiresAt'>,
  now = new Date(),
): ReviewLinkState {
  return link.state === 'active' && link.expiresAt <= now ? 'expired' : link.state;
}

const activeFilter = (workspaceId: string, projectId: string, now = new Date()) => ({
  workspaceId,
  projectId,
  state: 'active' as const,
  expiresAt: { $gt: now },
});

/** Which of the project's assets are in at least one Active link: "all" for a Whole-project link. */
export async function activeCoverage(
  workspaceId: string,
  projectId: string,
  session?: ClientSession,
): Promise<'all' | string[]> {
  const links = await ReviewLink.find(activeFilter(workspaceId, projectId))
    .select({ targetType: 1, assetIds: 1 })
    .session(session ?? null)
    .lean();
  if (links.some((l) => l.targetType === 'project')) return 'all';
  return [...new Set(links.flatMap((l) => l.assetIds ?? []))];
}

/** Re-applies "In review" to the project's current versions after any link change. */
export async function refreshReviewCoverage(
  workspaceId: string,
  projectId: string,
  session?: ClientSession,
): Promise<void> {
  await applyReviewCoverage(
    workspaceId,
    projectId,
    await activeCoverage(workspaceId, projectId, session),
    session,
  );
}

export async function isAssetInActiveLink(
  workspaceId: string,
  projectId: string,
  assetId: string,
  session?: ClientSession,
): Promise<boolean> {
  const hit = await ReviewLink.exists({
    ...activeFilter(workspaceId, projectId),
    $or: [{ targetType: 'project' }, { assetIds: assetId }],
  }).session(session ?? null);
  return Boolean(hit);
}

/** Project archived or moved to Trash (P-19, P-20): its Active links become Paused. */
export async function pauseProjectLinks(
  workspaceId: string,
  projectId: string,
  session?: ClientSession,
): Promise<void> {
  await ReviewLink.updateMany(
    { workspaceId, projectId, state: 'active' },
    { $set: { state: 'paused', pausedAt: new Date() } },
    session ? { session } : {},
  );
  await refreshReviewCoverage(workspaceId, projectId, session);
}

/** Project Active again: Paused links come back, or become Expired if their date passed (AC-19.2). */
export async function resumeProjectLinks(
  workspaceId: string,
  projectId: string,
  session?: ClientSession,
): Promise<void> {
  const now = new Date();
  const opts = session ? { session } : {};
  await ReviewLink.updateMany(
    { workspaceId, projectId, state: 'paused', expiresAt: { $gt: now } },
    { $set: { state: 'active', pausedAt: null } },
    opts,
  );
  await ReviewLink.updateMany(
    { workspaceId, projectId, state: 'paused', expiresAt: { $lte: now } },
    { $set: { state: 'expired', pausedAt: null } },
    opts,
  );
  await refreshReviewCoverage(workspaceId, projectId, session);
}

/** Clean-up job (CFG-77): records expiry on Active links and updates review states. */
export async function expireReviewLinks(now = new Date()): Promise<number> {
  const due = await ReviewLink.find({ state: 'active', expiresAt: { $lte: now } })
    .setOptions({ skipTenantCheck: true })
    .select({ _id: 1, workspaceId: 1, projectId: 1 })
    .limit(500)
    .lean();
  if (due.length === 0) return 0;
  await ReviewLink.updateMany(
    { _id: { $in: due.map((l) => l._id) }, state: 'active', expiresAt: { $lte: now } },
    { $set: { state: 'expired' } },
  ).setOptions({ skipTenantCheck: true });
  const projects = new Map(due.map((l) => [`${l.workspaceId}:${l.projectId}`, l]));
  for (const link of projects.values()) {
    try {
      await refreshReviewCoverage(link.workspaceId, link.projectId);
    } catch (error) {
      logger.error(
        { err: error, projectId: link.projectId },
        'Could not update review states after link expiry',
      );
    }
  }
  return due.length;
}

/** Current names of review links (asset history, P-42). Unknown IDs are left out. */
export async function findReviewLinkNames(workspaceId: string, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await ReviewLink.find({ workspaceId, _id: { $in: [...new Set(ids)] } })
    .select({ name: 1 })
    .lean();
  return new Map(rows.map((r) => [r._id, r.name ?? '']));
}
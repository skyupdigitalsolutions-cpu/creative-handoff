// File: src/modules/assets/bulk-edit.service.ts

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { notFound } from '../../errors/http-errors.js';
import type { ReviewState } from '../../shared/enums/index.js';
import type { MessageId, MessageParams } from '../../shared/messages/index.js';
import { buildFinalUrl, UTM_PARAMS, utmKey, type UtmValues } from '../../shared/utm/index.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import {
  findProjectName,
  requireReadableProject,
  requireWritableProject,
} from '../projects/project.service.js';
import { findTagsByIds } from '../tags/tag.service.js';
import { getUtmRules } from '../utm/index.js';

import { checkDetails, type DetailsInput } from './asset-details.rules.js';
import {
  buildDetailsWrite,
  changedResetFields,
  detailsOf,
  isCurrentApproved,
  notice,
  resetApproval,
  utmValuesOf,
} from './asset-details.service.js';
import { Asset, type AssetDoc } from './asset.model.js';
import { checkUtm } from './utm-check.js';

/**
 * P-26 bulk edit, spreadsheet style. Validation is all-or-nothing; conflicts are per row
 * (BR-26.1): any bad cell saves nothing (BE-02); rows someone else changed are skipped
 * (BE-04) and every other row is saved with its own rev check. Columns outside the editable
 * list are ignored (BR-26.2); text is stored as typed (BR-26.3).
 */

export const BULK_COLUMNS = [
  'name',
  'headline',
  'primaryText',
  'description',
  'cta',
  'ctaOther',
  'landingUrl',
  'language',
  'platforms',
  'format',
  'tags',
  ...UTM_PARAMS,
] as const;
export type BulkColumn = (typeof BULK_COLUMNS)[number];

export type BulkChanges = Partial<
  Omit<DetailsInput, 'internalNotes' | 'customFields' | 'manualMedia' | 'tags'> & Partial<UtmValues>
> & {
  /** A list, or text pasted as "a, b, c". */
  tags?: string[] | string | undefined;
};

export interface BulkRow {
  assetId: string;
  rev: number;
  name: string;
  reviewState: ReviewState | null;
  values: {
    headline: string;
    primaryText: string;
    description: string;
    cta: string | null;
    ctaOther: string | null;
    landingUrl: string;
    language: string | null;
    platforms: string[];
    format: string | null;
    tags: string[];
  } & UtmValues;
  /** Read-only, live preview column. */
  finalUrl: string;
}

const tooMany = (n: number) =>
  new AppError({
    status: 422,
    code: 'BULK_TOO_MANY',
    messageId: 'BE-01',
    params: { n, max: cfg.get('CFG-38') },
  });

async function toRows(assets: AssetDoc[]): Promise<BulkRow[]> {
  if (assets.length === 0) return [];
  const tags = await findTagsByIds(
    assets[0]!.workspaceId,
    assets.flatMap((a) => a.tagIds ?? []),
  );
  return assets.map((a) => {
    const d = detailsOf(a);
    const utm = utmValuesOf(a) ?? {
      utm_source: '',
      utm_medium: '',
      utm_campaign: '',
      utm_content: '',
      utm_term: '',
    };
    return {
      assetId: a._id,
      rev: a.rev ?? 0,
      name: a.name,
      reviewState: a.currentVersionId ? (a.reviewState ?? 'not_in_review') : null,
      values: {
        headline: d.headline,
        primaryText: d.primaryText,
        description: d.description,
        cta: d.cta,
        ctaOther: d.ctaOther,
        landingUrl: d.landingUrl,
        language: d.language,
        platforms: d.platforms,
        format: d.format,
        tags: (a.tagIds ?? [])
          .map((id) => tags.get(id))
          .filter((t): t is string => Boolean(t))
          .sort(),
        ...utm,
      },
      finalUrl: a.utm?.finalUrl ?? '',
    };
  });
}

/** Grid rows for the selected assets (P-26 step 2). */
export async function getBulkRows(
  workspaceId: string,
  projectId: string,
  assetIds: string[],
): Promise<BulkRow[]> {
  await requireReadableProject(workspaceId, projectId);
  const ids = [...new Set(assetIds)];
  if (ids.length > cfg.get('CFG-38')) throw tooMany(ids.length);
  const assets = (await Asset.find({
    workspaceId,
    projectId,
    state: 'active',
    _id: { $in: ids },
  }).lean()) as AssetDoc[];
  const byId = new Map(assets.map((a) => [a._id, a]));
  return toRows(ids.map((id) => byId.get(id)).filter((a): a is AssetDoc => Boolean(a)));
}

export interface CellIssue {
  assetId: string;
  column: string;
  messageId: MessageId;
  params: MessageParams;
}

export interface BulkSaveResult {
  saved: { assetId: string; rev: number }[];
  /** Changed by someone else meanwhile (BE-04): not saved. */
  skipped: { assetId: string; name: string }[];
  notice: ReturnType<typeof notice>;
}

export async function bulkEdit(input: {
  workspaceId: string;
  projectId: string;
  userId: string;
  rows: { assetId: string; rev: number; changes: BulkChanges }[];
  confirmWarnings: boolean;
  confirmResetApproval: boolean;
  actor: AuditActor;
}): Promise<BulkSaveResult> {
  const project = await requireWritableProject(input.workspaceId, input.projectId);
  if (input.rows.length > cfg.get('CFG-38')) throw tooMany(input.rows.length);
  const ids = [...new Set(input.rows.map((r) => r.assetId))];
  const assets = (await Asset.find({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    state: 'active',
    _id: { $in: ids },
  }).lean()) as AssetDoc[];
  if (assets.length !== ids.length) throw notFound('ASSET_NOT_FOUND');
  const byId = new Map(assets.map((a) => [a._id, a]));
  const rules = await getUtmRules(input.workspaceId);

  const errors: CellIssue[] = [];
  const warnings: CellIssue[] = [];
  const plans: {
    row: (typeof input.rows)[number];
    asset: AssetDoc;
    details: ReturnType<typeof checkDetails>['values'];
    utm: UtmValues | null;
    finalUrl: string | null;
    resetFields: string[];
  }[] = [];
  const batchKeys = new Map<string, string>();

  for (const row of input.rows) {
    const asset = byId.get(row.assetId)!;
    const changes = row.changes;
    // Tags may be pasted as "a, b, c".
    const tags =
      changes.tags === undefined
        ? undefined
        : Array.isArray(changes.tags)
          ? changes.tags
          : changes.tags.split(',');
    const checked = checkDetails({ ...changes, tags }, { mediaEditable: false });
    for (const e of checked.errors)
      errors.push({
        assetId: asset._id,
        column: e.field.split('.')[0]!,
        messageId: e.messageId,
        params: e.params ?? {},
      });
    for (const w of checked.warnings)
      warnings.push({ assetId: asset._id, column: w.field, messageId: w.messageId, params: w.params ?? {} });

    // UTM cells: checked like the UTM tab when any is edited, or when the landing URL changes.
    const utmEdited = UTM_PARAMS.some((p) => changes[p] !== undefined);
    const landingUrl = checked.values.landingUrl ?? detailsOf(asset).landingUrl;
    const stored = utmValuesOf(asset);
    let utm: UtmValues | null = null;
    let finalUrl: string | null = null;
    if (utmEdited) {
      const merged = {
        ...(stored ?? {}),
        ...Object.fromEntries(UTM_PARAMS.filter((p) => changes[p] !== undefined).map((p) => [p, changes[p]])),
      } as Partial<UtmValues>;
      const check = await checkUtm({
        workspaceId: input.workspaceId,
        assetId: asset._id,
        landingUrl,
        values: merged,
        rules,
        replaceExisting: false,
      });
      for (const e of check.errors)
        errors.push({
          assetId: asset._id,
          column: e.field === 'finalUrl' ? 'landingUrl' : e.field,
          messageId: e.messageId,
          params: e.params ?? {},
        });
      for (const w of check.warnings)
        warnings.push({
          assetId: asset._id,
          column: w.field,
          messageId: w.messageId,
          params: w.params ?? {},
        });
      if (check.existingInLandingUrl.length) {
        warnings.push({
          assetId: asset._id,
          column: 'landingUrl',
          messageId: 'UT-09',
          params: { existing: check.existingInLandingUrl.join(', ') },
        });
      }
      if (check.duplicate && !ids.includes(check.duplicate.assetId)) {
        const projectName = (await findProjectName(input.workspaceId, check.duplicate.projectId)) ?? '';
        warnings.push({
          assetId: asset._id,
          column: 'utm_campaign',
          messageId: 'UT-10',
          params: { assetName: check.duplicate.assetName, project: projectName },
        });
      }
      // Two rows of this save with the same 5 values (UTM-07 within the batch).
      if (check.errors.length === 0 && rules.duplicateWarning) {
        const key = utmKey(check.values);
        const other = batchKeys.get(key);
        if (other)
          warnings.push({
            assetId: asset._id,
            column: 'utm_campaign',
            messageId: 'UT-10',
            params: { assetName: byId.get(other)!.name, project: project.name },
          });
        else batchKeys.set(key, asset._id);
      }
      utm = check.values;
      finalUrl = check.finalUrl;
    } else if (stored && checked.values.landingUrl !== undefined) {
      const built = checked.values.landingUrl
        ? buildFinalUrl(checked.values.landingUrl, stored, { replaceExisting: true })
        : null;
      if (built?.tooLong)
        errors.push({
          assetId: asset._id,
          column: 'landingUrl',
          messageId: 'UT-12',
          params: { n: built.length },
        });
    }

    plans.push({
      row,
      asset,
      details: checked.values,
      utm,
      finalUrl,
      resetFields: changedResetFields(asset, checked.values),
    });
  }

  // Cells come back as fields named "<assetId>.<column>", each with its own message.
  const asFields = (cells: CellIssue[]) =>
    cells.map((c) => ({ field: `${c.assetId}.${c.column}`, messageId: c.messageId, params: c.params }));
  // BE-02: nothing is saved while any cell has an error.
  if (errors.length > 0) {
    throw new AppError({
      status: 422,
      code: 'BULK_CELL_ERRORS',
      messageId: 'BE-02',
      params: { n: errors.length },
      fields: asFields(errors),
    });
  }
  if (warnings.length > 0 && !input.confirmWarnings) {
    throw new AppError({
      status: 409,
      code: 'BULK_WARNINGS_CONFIRM',
      messageId: 'BE-06',
      params: { n: warnings.length },
      fields: asFields(warnings),
    });
  }
  const approved: typeof plans = [];
  for (const plan of plans)
    if (plan.resetFields.length > 0 && (await isCurrentApproved(plan.asset))) approved.push(plan);
  if (approved.length > 0 && !input.confirmResetApproval) {
    throw new AppError({
      status: 409,
      code: 'BULK_APPROVAL_RESET_CONFIRM',
      messageId: 'BE-05',
      params: { n: approved.length },
    });
  }

  const saved: BulkSaveResult['saved'] = [];
  const skipped: BulkSaveResult['skipped'] = [];
  const columns = new Set<string>();
  for (const plan of plans) {
    const write = await buildDetailsWrite(plan.asset, plan.details, input.userId);
    if (plan.utm) {
      write.set.utm = {
        ...plan.utm,
        finalUrl: plan.finalUrl ?? '',
        templateId: plan.asset.utm?.templateId ?? null,
        savedAt: new Date(),
        savedBy: input.userId,
      };
      write.set.utmKey = utmKey(plan.utm);
      delete write.set['utm.finalUrl'];
      write.changes.utm = { from: utmValuesOf(plan.asset), to: plan.utm };
    }
    if (Object.keys(write.set).length === 0) continue;
    const isApproved = approved.includes(plan);
    // BR-26.1: each row with its own rev check; a conflict skips only that row.
    const row = await withTransaction(async (session) => {
      const updated = (await Asset.findOneAndUpdate(
        { workspaceId: input.workspaceId, _id: plan.asset._id, state: 'active', rev: plan.row.rev },
        { $set: write.set },
        { returnDocument: 'after', session },
      ).lean()) as AssetDoc | null;
      if (!updated) return null;
      if (isApproved) await resetApproval(plan.asset, plan.resetFields, input.actor, session);
      // The asset's history shows UTM saves made here too (P-42 step 2).
      const utmChange = write.changes.utm;
      if (plan.utm && utmChange && JSON.stringify(utmChange.from) !== JSON.stringify(utmChange.to)) {
        await recordAudit(
          input.actor,
          {
            action: 'UTM_SAVED',
            workspaceId: input.workspaceId,
            entityType: 'asset',
            entityId: plan.asset._id,
            metadata: {
              from: utmChange.from,
              to: utmChange.to,
              finalUrl: plan.finalUrl ?? '',
              source: 'bulk_edit',
            },
          },
          session,
        );
      }
      return updated;
    });
    if (!row) {
      skipped.push({ assetId: plan.asset._id, name: plan.asset.name });
      continue;
    }
    saved.push({ assetId: row._id, rev: row.rev ?? 0 });
    Object.keys(write.changes).forEach((c) => columns.add(c));
  }

  if (saved.length > 0) {
    await recordAudit(input.actor, {
      action: 'BULK_EDIT',
      workspaceId: input.workspaceId,
      entityType: 'project',
      entityId: input.projectId,
      metadata: {
        assets: saved.map((s) => s.assetId),
        fields: [...columns],
        skipped: skipped.map((s) => s.assetId),
      },
    });
  }
  return {
    saved,
    skipped,
    notice: skipped.length
      ? notice('BE-04', { saved: saved.length, n: skipped.length })
      : notice('BE-03', { n: saved.length }),
  };
}
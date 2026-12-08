// File: src/modules/assets/asset-details.service.ts

import type { ClientSession } from 'mongoose';

import { withTransaction } from '../../database/transaction.js';
import { AppError, type FieldError } from '../../errors/app-error.js';
import { notFound, revisionConflict } from '../../errors/http-errors.js';
import type { ReviewState } from '../../shared/enums/index.js';
import { formatMessage, type MessageId, type MessageParams } from '../../shared/messages/index.js';
import {
  buildFinalUrl,
  EMPTY_UTM,
  fillPattern,
  UTM_PARAMS,
  utmKey,
  type UtmValues,
} from '../../shared/utm/index.js';
import { formatIstDateTime } from '../../utils/dates.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import {
  findProjectName,
  requireReadableProject,
  requireWritableProject,
} from '../projects/project.service.js';
import { isAssetInActiveLink } from '../review-links/review-link-state.service.js';
import { findOrCreateTags, findTagsByIds } from '../tags/tag.service.js';
import { displayName, findUsersByIds } from '../users/user.service.js';
import { formatOf, getUtmRules, type UtmRulesView } from '../utm/index.js';

import {
  checkDetails,
  RESET_FIELD_LABELS,
  RESET_FIELDS,
  type DetailsInput,
  type DetailsValues,
} from './asset-details.rules.js';
import { AssetVersion } from './asset-version.model.js';
import { Asset, type AssetDoc } from './asset.model.js';
import { assetNameKey } from './asset.service.js';
import { previewKindFor } from './processing.service.js';
import { checkUtm, type UtmCheck } from './utm-check.js';

/**
 * Asset details (P-25) and the UTM link (P-30). Details belong to the asset, so new versions
 * keep them (BR-25.2). Changing a "Resets approval" field on an Approved version needs the
 * AD-01 confirmation and sends the version back to review (BR-25.4).
 */

export const notice = (messageId: MessageId, params: MessageParams = {}) => ({
  messageId,
  message: formatMessage(messageId, params),
  params,
});

export function fieldErrors(fields: FieldError[]): AppError {
  return new AppError({
    status: 400,
    code: 'VALIDATION_FAILED',
    messageId: 'GEN-09',
    params: { n: fields.length },
    fields,
  });
}

async function loadAsset(workspaceId: string, assetId: string, writable: boolean) {
  const asset = (await Asset.findOne({
    workspaceId,
    _id: assetId,
    state: 'active',
  }).lean()) as AssetDoc | null;
  if (!asset) throw notFound('ASSET_NOT_FOUND');
  const project = writable
    ? await requireWritableProject(workspaceId, asset.projectId)
    : await requireReadableProject(workspaceId, asset.projectId);
  return { asset, project };
}

/** Dimensions can be typed only for files with no preview (FF-23). */
async function mediaInfo(asset: AssetDoc) {
  const versionId = asset.currentVersionId ?? asset.latestVersionId;
  const version = versionId
    ? await AssetVersion.findOne({ workspaceId: asset.workspaceId, _id: versionId })
        .select({ fileType: 1, media: 1, processingState: 1, createdAt: 1 })
        .lean()
    : null;
  const editable = version ? previewKindFor(version.fileType) === null : false;
  const manual = asset.details?.manualMedia;
  const media = editable
    ? manual
      ? {
          width: manual.width ?? null,
          height: manual.height ?? null,
          durationSec: manual.durationSec ?? null,
          pages: null,
          source: 'manual' as const,
        }
      : null
    : version?.media && version.processingState === 'available'
      ? {
          width: version.media.width ?? null,
          height: version.media.height ?? null,
          durationSec: version.media.durationSec ?? null,
          pages: version.media.pages ?? null,
          source: 'file' as const,
        }
      : null;
  return { editable, media, versionCreatedAt: version?.createdAt ?? asset.createdAt };
}

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

export interface DetailsView {
  headline: string;
  primaryText: string;
  description: string;
  cta: string | null;
  ctaOther: string | null;
  landingUrl: string;
  language: string | null;
  platforms: string[];
  format: string | null;
  internalNotes: string;
  customFields: { name: string; value: string }[];
}

export interface UtmView extends UtmValues {
  finalUrl: string;
  templateId: string | null;
  savedAt: Date | null;
  savedBy: { id: string; name: string } | null;
}

export const detailsOf = (asset: AssetDoc): DetailsView => {
  const d = asset.details;
  return {
    headline: d?.headline ?? '',
    primaryText: d?.primaryText ?? '',
    description: d?.description ?? '',
    cta: d?.cta ?? null,
    ctaOther: d?.ctaOther ?? null,
    landingUrl: d?.landingUrl ?? '',
    language: d?.language ?? null,
    platforms: d?.platforms ?? [],
    format: d?.format ?? null,
    internalNotes: d?.internalNotes ?? '',
    customFields: (d?.customFields ?? []).map((f) => ({ name: f.name, value: f.value ?? '' })),
  };
};

export const utmValuesOf = (asset: AssetDoc): UtmValues | null =>
  asset.utm
    ? {
        utm_source: asset.utm.utm_source ?? '',
        utm_medium: asset.utm.utm_medium ?? '',
        utm_campaign: asset.utm.utm_campaign ?? '',
        utm_content: asset.utm.utm_content ?? '',
        utm_term: asset.utm.utm_term ?? '',
      }
    : null;

async function utmView(asset: AssetDoc): Promise<UtmView | null> {
  const values = utmValuesOf(asset);
  if (!values || !asset.utm) return null;
  const users = await findUsersByIds(asset.utm.savedBy ? [asset.utm.savedBy] : []);
  return {
    ...values,
    finalUrl: asset.utm.finalUrl ?? '',
    templateId: asset.utm.templateId ?? null,
    savedAt: asset.utm.savedAt ?? null,
    savedBy: asset.utm.savedBy
      ? { id: asset.utm.savedBy, name: displayName(users.get(asset.utm.savedBy)) }
      : null,
  };
}

export interface AssetDetailsPage {
  asset: {
    id: string;
    name: string;
    projectId: string;
    reviewState: ReviewState | null;
    readOnly: boolean;
    rev: number;
  };
  details: DetailsView;
  tags: string[];
  utm: UtmView | null;
  media: {
    width: number | null;
    height: number | null;
    durationSec: number | null;
    pages: number | null;
    source: 'file' | 'manual';
  } | null;
  mediaEditable: boolean;
}

async function toPage(asset: AssetDoc, readOnly: boolean): Promise<AssetDetailsPage> {
  const [tags, info, utm] = await Promise.all([
    findTagsByIds(asset.workspaceId, asset.tagIds ?? []),
    mediaInfo(asset),
    utmView(asset),
  ]);
  return {
    asset: {
      id: asset._id,
      name: asset.name,
      projectId: asset.projectId,
      reviewState: asset.currentVersionId ? (asset.reviewState ?? 'not_in_review') : null,
      readOnly,
      rev: asset.rev ?? 0,
    },
    details: detailsOf(asset),
    tags: [...tags.values()].sort(),
    utm,
    media: info.media,
    mediaEditable: info.editable,
  };
}

/** GET details (P-25 Details tab). */
export async function getAssetDetails(workspaceId: string, assetId: string): Promise<AssetDetailsPage> {
  const { asset, project } = await loadAsset(workspaceId, assetId, false);
  return toPage(asset, project.state === 'archived');
}

// ---------------------------------------------------------------------------------------------
// Approval reset (BR-25.4)
// ---------------------------------------------------------------------------------------------

/** Which "Resets approval" fields differ between the stored details and the new values. */
export function changedResetFields(asset: AssetDoc, values: DetailsValues): string[] {
  const current = detailsOf(asset);
  const changed = RESET_FIELDS.filter(
    (f) => values[f] !== undefined && (values[f] ?? null) !== (current[f] ?? null),
  );
  return [...new Set(changed.map((f) => RESET_FIELD_LABELS[f]))];
}

/** The current version is Approved (only then can details reset it). */
export async function isCurrentApproved(asset: AssetDoc, session?: ClientSession): Promise<boolean> {
  if (!asset.currentVersionId) return false;
  const v = await AssetVersion.findOne({ workspaceId: asset.workspaceId, _id: asset.currentVersionId })
    .select({ reviewState: 1 })
    .session(session ?? null)
    .lean();
  return v?.reviewState === 'approved';
}

/** Approved → In review (or Not in review without an Active link); history keeps the approval. */
export async function resetApproval(
  asset: AssetDoc,
  fields: string[],
  actor: AuditActor,
  session: ClientSession,
): Promise<void> {
  if (!asset.currentVersionId) return;
  const inLink = await isAssetInActiveLink(asset.workspaceId, asset.projectId, asset._id, session);
  const state: ReviewState = inLink ? 'in_review' : 'not_in_review';
  const moved = await AssetVersion.updateOne(
    { workspaceId: asset.workspaceId, _id: asset.currentVersionId, reviewState: 'approved' },
    { $set: { reviewState: state } },
    { session },
  );
  if (moved.modifiedCount !== 1) return;
  await Asset.updateOne(
    { workspaceId: asset.workspaceId, _id: asset._id },
    { $set: { reviewState: state } },
    { session, timestamps: false },
  );
  await recordAudit(
    actor,
    {
      action: 'DETAILS_CHANGED_AFTER_APPROVAL',
      workspaceId: asset.workspaceId,
      entityType: 'asset_version',
      entityId: asset.currentVersionId,
      metadata: { assetId: asset._id, fields, newState: state },
    },
    session,
  );
}

// ---------------------------------------------------------------------------------------------
// Saving details (shared by P-25 and P-26)
// ---------------------------------------------------------------------------------------------

interface DetailsWrite {
  set: Record<string, unknown>;
  changes: Record<string, { from: unknown; to: unknown }>;
  /** BR-30.6: the final URL was rebuilt for a new landing URL (AD-05). */
  finalUrlRebuilt: boolean;
}

/** Turns checked values into the $set for one asset, with old/new pairs for the audit log. */
export async function buildDetailsWrite(
  asset: AssetDoc,
  values: DetailsValues,
  userId: string,
): Promise<DetailsWrite> {
  const set: Record<string, unknown> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const current = detailsOf(asset);
  const record = (field: string, path: string, from: unknown, to: unknown) => {
    if (JSON.stringify(from ?? null) === JSON.stringify(to ?? null)) return;
    set[path] = to;
    changes[field] = { from, to };
  };

  if (values.name !== undefined && values.name !== asset.name) {
    set.name = values.name;
    set.nameKey = assetNameKey(values.name);
    changes.name = { from: asset.name, to: values.name };
  }
  for (const field of [
    'headline',
    'primaryText',
    'description',
    'cta',
    'ctaOther',
    'landingUrl',
    'language',
    'platforms',
    'format',
    'internalNotes',
    'customFields',
  ] as const) {
    if (values[field] !== undefined) record(field, `details.${field}`, current[field], values[field]);
  }
  if (values.manualMedia !== undefined) {
    record('manualMedia', 'details.manualMedia', asset.details?.manualMedia ?? null, values.manualMedia);
  }
  if (values.tags !== undefined) {
    const before = [...(await findTagsByIds(asset.workspaceId, asset.tagIds ?? [])).values()].sort();
    const after = [...values.tags].sort();
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      set.tagIds = await findOrCreateTags(asset.workspaceId, userId, values.tags);
      changes.tags = { from: before, to: after };
    }
  }

  // BR-30.6: a new landing URL rebuilds the final URL with the stored UTM values.
  let finalUrlRebuilt = false;
  const stored = utmValuesOf(asset);
  if (changes.landingUrl && stored && asset.utm) {
    const built = values.landingUrl
      ? buildFinalUrl(values.landingUrl, stored, { replaceExisting: true })
      : null;
    set['utm.finalUrl'] = built && !built.tooLong ? built.url : '';
    changes.finalUrl = { from: asset.utm.finalUrl ?? '', to: set['utm.finalUrl'] };
    finalUrlRebuilt = true;
  }
  return { set, changes, finalUrlRebuilt };
}

export interface UpdateDetailsInput extends DetailsInput {
  workspaceId: string;
  assetId: string;
  userId: string;
  rev: number;
  confirmResetApproval: boolean;
  actor: AuditActor;
}

export async function updateAssetDetails(input: UpdateDetailsInput) {
  const { asset } = await loadAsset(input.workspaceId, input.assetId, true);
  const { editable } = await mediaInfo(asset);
  const checked = checkDetails(input, { mediaEditable: editable });
  if (checked.errors.length > 0) throw fieldErrors(checked.errors);

  const resetFields = changedResetFields(asset, checked.values);
  const approved = resetFields.length > 0 && (await isCurrentApproved(asset));
  if (approved && !input.confirmResetApproval) {
    // AD-01: the dialog asks first; the browser resends with confirmResetApproval.
    throw new AppError({
      status: 409,
      code: 'APPROVAL_RESET_CONFIRM',
      messageId: 'AD-01',
      params: { fields: resetFields.join(', ') },
    });
  }

  const write = await buildDetailsWrite(asset, checked.values, input.userId);
  if (Object.keys(write.set).length === 0) {
    if ((asset.rev ?? 0) !== input.rev)
      throw revisionConflict({ name: 'Someone', time: formatIstDateTime(asset.updatedAt) });
    return { page: await toPage(asset, false), notices: [notice('GEN-11')], warnings: checked.warnings };
  }

  const saved = await withTransaction(async (session) => {
    const row = (await Asset.findOneAndUpdate(
      { workspaceId: input.workspaceId, _id: asset._id, state: 'active', rev: input.rev },
      { $set: write.set },
      { returnDocument: 'after', session },
    ).lean()) as AssetDoc | null;
    if (!row) {
      const latest = await Asset.findOne({ workspaceId: input.workspaceId, _id: asset._id }).lean();
      throw revisionConflict({ name: 'Someone', time: formatIstDateTime(latest?.updatedAt ?? new Date()) });
    }
    if (approved) await resetApproval(asset, resetFields, input.actor, session);
    await recordAudit(
      input.actor,
      {
        action: 'ASSET_DETAILS_UPDATED',
        workspaceId: input.workspaceId,
        entityType: 'asset',
        entityId: asset._id,
        metadata: { changes: write.changes, ...(approved ? { approvalReset: true } : {}) },
      },
      session,
    );
    return row;
  });

  const fresh = (await Asset.findOne({ workspaceId: input.workspaceId, _id: saved._id }).lean()) as AssetDoc;
  return {
    page: await toPage(fresh, false),
    notices: [notice('GEN-11'), ...(write.finalUrlRebuilt ? [notice('AD-05')] : [])],
    warnings: checked.warnings,
  };
}

// ---------------------------------------------------------------------------------------------
// P-30 UTM builder
// ---------------------------------------------------------------------------------------------

const yyyymm = (date: Date) =>
  new Date(date.getTime() + 330 * 60_000).toISOString().slice(0, 7).replace('-', '');

/** Fills a template for this asset (P-30 step 2); placeholder values are normalised. */
async function fillTemplate(
  asset: AssetDoc,
  project: { name: string; clientName?: string | null },
  rules: UtmRulesView,
  templateId: string | null,
) {
  const template = templateId
    ? rules.templates.find((t) => t.id === templateId)
    : rules.templates.find((t) => t.isDefault);
  if (!template) return null;
  const info = await mediaInfo(asset);
  const d = detailsOf(asset);
  const context = {
    project: project.name,
    client: project.clientName ?? '',
    asset_name: asset.name,
    platform: d.platforms[0] ?? '',
    format: d.format ?? '',
    language: d.language ?? '',
    yyyymm: yyyymm(info.versionCreatedAt),
  };
  const values = { ...EMPTY_UTM };
  for (const param of UTM_PARAMS)
    values[param] = fillPattern(template.patterns[param], context, formatOf(rules));
  return { templateId: template.id, values };
}

export interface UtmBuilderPage {
  rules: Pick<
    UtmRulesView,
    'separator' | 'lowerCase' | 'required' | 'listMode' | 'duplicateWarning' | 'sources' | 'mediums'
  > & {
    templates: { id: string; name: string; isDefault: boolean }[];
  };
  landingUrl: string;
  /** UT-05 when the landing URL is missing or invalid. */
  notice: ReturnType<typeof notice> | null;
  saved: UtmView | null;
  /** Saved values, or a template filled in (the default one unless templateId is given). */
  values: UtmValues;
  templateId: string | null;
  finalUrl: string | null;
  existingInLandingUrl: string[];
  rev: number;
}

export async function getUtmBuilder(
  workspaceId: string,
  assetId: string,
  templateId: string | null,
): Promise<UtmBuilderPage> {
  const { asset, project } = await loadAsset(workspaceId, assetId, false);
  const rules = await getUtmRules(workspaceId);
  const saved = await utmView(asset);
  const filled = !saved || templateId ? await fillTemplate(asset, project, rules, templateId) : null;
  const values = filled?.values ?? utmValuesOf(asset) ?? { ...EMPTY_UTM };
  const landingUrl = detailsOf(asset).landingUrl;
  const check = await checkUtm({ workspaceId, assetId, landingUrl, values, rules, replaceExisting: false });
  return {
    rules: {
      separator: rules.separator,
      lowerCase: rules.lowerCase,
      required: rules.required,
      listMode: rules.listMode,
      duplicateWarning: rules.duplicateWarning,
      sources: rules.sources,
      mediums: rules.mediums,
      templates: rules.templates.map((t) => ({ id: t.id, name: t.name, isDefault: t.isDefault })),
    },
    landingUrl,
    notice: check.errors.some((e) => e.messageId === 'UT-05') ? notice('UT-05') : null,
    saved,
    values,
    templateId: filled?.templateId ?? saved?.templateId ?? null,
    finalUrl: check.finalUrl,
    existingInLandingUrl: check.existingInLandingUrl,
    rev: asset.rev ?? 0,
  };
}

/** Messages for a check result: UT-11 per adjustment, UT-06 warnings, UT-09 / UT-10 prompts. */
export function utmNotices(check: UtmCheck, projectName: string | null) {
  return {
    adjustments: check.adjusted.map((a) => ({
      field: a.param,
      ...notice('UT-11', { before: a.before, after: a.after }),
    })),
    warnings: check.warnings.map((w) => ({ field: w.field, ...notice(w.messageId, w.params ?? {}) })),
    replacePrompt: check.existingInLandingUrl.length
      ? notice('UT-09', { existing: check.existingInLandingUrl.join(', ') })
      : null,
    duplicatePrompt: check.duplicate
      ? notice('UT-10', { assetName: check.duplicate.assetName, project: projectName ?? '' })
      : null,
  };
}

/** Live check for the UTM tab (normalised values, final URL, messages). Saves nothing. */
export async function previewUtm(input: {
  workspaceId: string;
  assetId: string;
  values: Partial<UtmValues>;
  replaceExisting: boolean;
}) {
  const { asset } = await loadAsset(input.workspaceId, input.assetId, false);
  const rules = await getUtmRules(input.workspaceId);
  const check = await checkUtm({ ...input, landingUrl: detailsOf(asset).landingUrl, rules });
  const projectName = check.duplicate
    ? await findProjectName(input.workspaceId, check.duplicate.projectId)
    : null;
  return {
    values: check.values,
    finalUrl: check.finalUrl,
    errors: check.errors.map((e) => ({ field: e.field, ...notice(e.messageId, e.params ?? {}) })),
    ...utmNotices(check, projectName),
  };
}

export async function saveUtm(input: {
  workspaceId: string;
  assetId: string;
  userId: string;
  rev: number;
  values: Partial<UtmValues>;
  templateId?: string | null | undefined;
  replaceExisting: boolean;
  confirmDuplicate: boolean;
  actor: AuditActor;
}) {
  const { asset } = await loadAsset(input.workspaceId, input.assetId, true);
  const rules = await getUtmRules(input.workspaceId);
  const check = await checkUtm({
    workspaceId: input.workspaceId,
    assetId: asset._id,
    landingUrl: detailsOf(asset).landingUrl,
    values: input.values,
    rules,
    replaceExisting: input.replaceExisting,
  });
  // BR-30.5: errors (including Block mode and required parameters) can't be saved by any route.
  if (check.errors.length > 0) throw fieldErrors(check.errors);
  if (check.existingInLandingUrl.length > 0) {
    throw new AppError({
      status: 409,
      code: 'UTM_REPLACE_CONFIRM',
      messageId: 'UT-09',
      params: { existing: check.existingInLandingUrl.join(', ') },
    });
  }
  if (check.duplicate && !input.confirmDuplicate) {
    throw new AppError({
      status: 409,
      code: 'UTM_DUPLICATE_CONFIRM',
      messageId: 'UT-10',
      params: {
        assetName: check.duplicate.assetName,
        project: (await findProjectName(input.workspaceId, check.duplicate.projectId)) ?? '',
      },
    });
  }

  const templateId =
    input.templateId && rules.templates.some((t) => t.id === input.templateId) ? input.templateId : null;
  const utm = {
    ...check.values,
    finalUrl: check.finalUrl ?? '',
    templateId,
    savedAt: new Date(),
    savedBy: input.userId,
  };
  const saved = await withTransaction(async (session) => {
    const row = (await Asset.findOneAndUpdate(
      { workspaceId: input.workspaceId, _id: asset._id, state: 'active', rev: input.rev },
      { $set: { utm, utmKey: utmKey(check.values) } },
      { returnDocument: 'after', session },
    ).lean()) as AssetDoc | null;
    if (!row) {
      const latest = await Asset.findOne({ workspaceId: input.workspaceId, _id: asset._id }).lean();
      throw revisionConflict({ name: 'Someone', time: formatIstDateTime(latest?.updatedAt ?? new Date()) });
    }
    await recordAudit(
      input.actor,
      {
        action: 'UTM_SAVED',
        workspaceId: input.workspaceId,
        entityType: 'asset',
        entityId: asset._id,
        metadata: {
          from: utmValuesOf(asset),
          to: check.values,
          finalUrl: utm.finalUrl,
          templateId,
          replacedExisting: input.replaceExisting,
        },
      },
      session,
    );
    return row;
  });
  return {
    utm: await utmView(saved),
    rev: saved.rev ?? 0,
    notices: [notice('GEN-11')],
    ...utmNotices({ ...check, existingInLandingUrl: [], duplicate: null }, null),
  };
}
// File: src/modules/utm/utm-rules.service.ts

import { cfg } from '../../config/cfg.service.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError, type FieldError } from '../../errors/app-error.js';
import { notFound, revisionConflict } from '../../errors/http-errors.js';
import type { MessageId, MessageParams } from '../../shared/messages/index.js';
import {
  normalizeUtmValue,
  patternTextIsValid,
  unknownPlaceholders,
  UTM_PARAMS,
  type UtmFormat,
  type UtmParam,
  type UtmValues,
} from '../../shared/utm/index.js';
import { formatIstDateTime } from '../../utils/dates.js';
import { newId } from '../../utils/id.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { findWorkspaceForReview } from '../workspaces/workspace.service.js';

import { UtmRules, type UtmRulesDoc } from './utm-rules.model.js';

/**
 * P-29 workspace UTM rules and templates. Rule changes apply only to values built or saved
 * afterwards (BR-29.1); deleting a list value or template changes no asset (BR-29.2).
 */

export type ListMode = 'off' | 'warn' | 'block';

export interface UtmTemplateView {
  id: string;
  name: string;
  patterns: UtmValues;
  isDefault: boolean;
}

export interface UtmRulesView {
  separator: '_' | '-';
  lowerCase: boolean;
  required: UtmParam[];
  listMode: ListMode;
  duplicateWarning: boolean;
  sources: string[];
  mediums: string[];
  templates: UtmTemplateView[];
  limits: { maxListValues: number; maxTemplates: number };
  rev: number;
}

const patternsOf = (p: Partial<UtmValues> | null | undefined): UtmValues => ({
  utm_source: p?.utm_source ?? '',
  utm_medium: p?.utm_medium ?? '',
  utm_campaign: p?.utm_campaign ?? '',
  utm_content: p?.utm_content ?? '',
  utm_term: p?.utm_term ?? '',
});

function toView(doc: UtmRulesDoc): UtmRulesView {
  return {
    separator: doc.separator,
    lowerCase: doc.lowerCase,
    required: [...new Set(['utm_source', ...(doc.required ?? [])])].filter((p): p is UtmParam =>
      (UTM_PARAMS as readonly string[]).includes(p),
    ),
    listMode: doc.listMode,
    duplicateWarning: doc.duplicateWarning,
    sources: doc.sources ?? [],
    mediums: doc.mediums ?? [],
    templates: (doc.templates ?? []).map((t) => ({
      id: t._id,
      name: t.name,
      patterns: patternsOf(t.patterns),
      isDefault: t.isDefault,
    })),
    limits: { maxListValues: cfg.get('CFG-80'), maxTemplates: cfg.get('CFG-81') },
    rev: doc.rev ?? 0,
  };
}

export const formatOf = (rules: Pick<UtmRulesView, 'separator' | 'lowerCase'>): UtmFormat => ({
  separator: rules.separator,
  lowerCase: rules.lowerCase,
});

/** The workspace's rules, created with the defaults on first use (CFG-39 to CFG-44). */
async function loadRules(workspaceId: string): Promise<UtmRulesDoc> {
  const existing = (await UtmRules.findOne({ workspaceId }).lean()) as UtmRulesDoc | null;
  if (existing) return existing;
  const workspace = await findWorkspaceForReview(workspaceId);
  if (!workspace) throw notFound('WORKSPACE_NOT_FOUND');
  const settings = workspace.settings;
  const lists =
    (settings.utmLists as { sources?: string[]; mediums?: string[] } | undefined) ?? cfg.get('CFG-44');
  await UtmRules.updateOne(
    { workspaceId },
    {
      $setOnInsert: {
        _id: newId('utr'),
        workspaceId,
        separator: cfg.getForWorkspace('CFG-39', settings),
        lowerCase: cfg.getForWorkspace('CFG-40', settings),
        required: cfg.getForWorkspace('CFG-41', settings),
        listMode: cfg.getForWorkspace('CFG-42', settings),
        duplicateWarning: cfg.getForWorkspace('CFG-43', settings),
        sources: lists.sources ?? [],
        mediums: lists.mediums ?? [],
        templates: [],
      },
    },
    { upsert: true },
  );
  return (await UtmRules.findOne({ workspaceId }).lean()) as UtmRulesDoc;
}

/** The current rules, for the builder (P-30), bulk edit (P-26) and the settings page. */
export async function getUtmRules(workspaceId: string): Promise<UtmRulesView> {
  return toView(await loadRules(workspaceId));
}

function fieldErrors(fields: FieldError[]): AppError {
  return new AppError({
    status: 400,
    code: 'VALIDATION_FAILED',
    messageId: 'GEN-09',
    params: { n: fields.length },
    fields,
  });
}

const err = (field: string, messageId: MessageId, params: MessageParams = {}): FieldError => ({
  field,
  messageId,
  params,
});

/** Normalises a controlled list (FF-21), refusing duplicates (UT-03) and long lists (FD-25). */
function checkList(
  field: 'sources' | 'mediums',
  values: string[],
  format: UtmFormat,
  errors: FieldError[],
): string[] {
  const out: string[] = [];
  values.forEach((raw, i) => {
    const result = normalizeUtmValue(raw, format);
    if (!result.ok) {
      errors.push(err(`${field}.${i}`, 'FD-31'));
      return;
    }
    if (out.includes(result.value)) {
      errors.push(err(`${field}.${i}`, 'UT-03', { value: result.value }));
      return;
    }
    out.push(result.value);
  });
  const max = cfg.get('CFG-80');
  if (out.length > max) errors.push(err(field, 'FD-25', { max, items: 'values' }));
  return out;
}

function changesBetween(before: UtmRulesView, after: Record<string, unknown>) {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [key, to] of Object.entries(after)) {
    const from = before[key as keyof UtmRulesView];
    if (JSON.stringify(from) !== JSON.stringify(to)) changes[key] = { from, to };
  }
  return changes;
}

async function save(
  workspaceId: string,
  rev: number,
  update: Record<string, unknown>,
  audit: { actor: AuditActor; metadata: Record<string, unknown> },
): Promise<UtmRulesView> {
  const saved = await withTransaction(async (session) => {
    const row = (await UtmRules.findOneAndUpdate({ workspaceId, rev }, update, {
      returnDocument: 'after',
      session,
    }).lean()) as UtmRulesDoc | null;
    if (!row) {
      const latest = await UtmRules.findOne({ workspaceId }).lean();
      throw revisionConflict({ name: 'Someone', time: formatIstDateTime(latest?.updatedAt ?? new Date()) });
    }
    await recordAudit(
      audit.actor,
      {
        action: 'UTM_RULES_CHANGED',
        workspaceId,
        entityType: 'utm_rules',
        entityId: row._id,
        metadata: audit.metadata,
      },
      session,
    );
    return row;
  });
  return toView(saved);
}

// ---------------------------------------------------------------------------------------------
// Format, required parameters, lists, duplicate warning
// ---------------------------------------------------------------------------------------------

export interface UpdateRulesInput {
  workspaceId: string;
  rev: number;
  separator?: '_' | '-' | undefined;
  lowerCase?: boolean | undefined;
  required?: UtmParam[] | undefined;
  listMode?: ListMode | undefined;
  duplicateWarning?: boolean | undefined;
  sources?: string[] | undefined;
  mediums?: string[] | undefined;
  actor: AuditActor;
}

export async function updateUtmRules(input: UpdateRulesInput): Promise<UtmRulesView> {
  const current = toView(await loadRules(input.workspaceId));
  const format: UtmFormat = {
    separator: input.separator ?? current.separator,
    lowerCase: input.lowerCase ?? current.lowerCase,
  };
  const errors: FieldError[] = [];
  const set: Record<string, unknown> = {};
  if (input.separator !== undefined) set.separator = input.separator;
  if (input.lowerCase !== undefined) set.lowerCase = input.lowerCase;
  if (input.listMode !== undefined) set.listMode = input.listMode;
  if (input.duplicateWarning !== undefined) set.duplicateWarning = input.duplicateWarning;
  // utm_source is always required (locked).
  if (input.required !== undefined) set.required = [...new Set(['utm_source', ...input.required])];
  if (input.sources !== undefined) set.sources = checkList('sources', input.sources, format, errors);
  if (input.mediums !== undefined) set.mediums = checkList('mediums', input.mediums, format, errors);
  if (errors.length > 0) throw fieldErrors(errors);

  // BR-29.1: stored asset values are not rewritten; only future saves follow the new rules.
  return save(
    input.workspaceId,
    input.rev,
    { $set: set },
    {
      actor: input.actor,
      metadata: { changes: changesBetween(current, set) },
    },
  );
}

// ---------------------------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------------------------

const nameKeyOf = (name: string) => name.trim().toLowerCase();

function checkPatterns(patterns: Partial<UtmValues>, format: UtmFormat, errors: FieldError[]): UtmValues {
  const out = patternsOf(patterns);
  for (const param of UTM_PARAMS) {
    const pattern = out[param].trim();
    out[param] = pattern;
    if (!pattern) continue;
    const unknown = unknownPlaceholders(pattern);
    if (unknown.length > 0) {
      errors.push(err(`patterns.${param}`, 'UT-01', { token: unknown[0]! }));
      continue;
    }
    if (pattern.length > 200 || !patternTextIsValid(pattern, format))
      errors.push(err(`patterns.${param}`, 'FD-31'));
  }
  return out;
}

export interface TemplateInput {
  workspaceId: string;
  rev: number;
  name?: string | undefined;
  patterns?: Partial<UtmValues> | undefined;
  isDefault?: boolean | undefined;
  actor: AuditActor;
}

function checkName(rules: UtmRulesView, name: string, exceptId: string | null, errors: FieldError[]): void {
  const clash = rules.templates.find((t) => t.id !== exceptId && nameKeyOf(t.name) === nameKeyOf(name));
  if (clash) errors.push(err('name', 'FD-28', { item: 'template', value: name }));
}

export async function createUtmTemplate(input: TemplateInput & { name: string }): Promise<UtmRulesView> {
  const rules = toView(await loadRules(input.workspaceId));
  const errors: FieldError[] = [];
  const max = cfg.get('CFG-81');
  if (rules.templates.length >= max) errors.push(err('templates', 'FD-25', { max, items: 'templates' }));
  checkName(rules, input.name, null, errors);
  const patterns = checkPatterns(input.patterns ?? {}, formatOf(rules), errors);
  if (errors.length > 0) throw fieldErrors(errors);

  const id = newId('utt');
  const makeDefault = input.isDefault === true || rules.templates.length === 0;
  const templates = [
    ...rules.templates.map((t) => ({
      _id: t.id,
      name: t.name,
      nameKey: nameKeyOf(t.name),
      patterns: t.patterns,
      isDefault: makeDefault ? false : t.isDefault,
    })),
    { _id: id, name: input.name, nameKey: nameKeyOf(input.name), patterns, isDefault: makeDefault },
  ];
  return save(
    input.workspaceId,
    input.rev,
    { $set: { templates } },
    {
      actor: input.actor,
      metadata: { template: { action: 'created', id, name: input.name, patterns } },
    },
  );
}

export async function updateUtmTemplate(
  input: TemplateInput & { templateId: string },
): Promise<UtmRulesView> {
  const rules = toView(await loadRules(input.workspaceId));
  const current = rules.templates.find((t) => t.id === input.templateId);
  if (!current) throw notFound('UTM_TEMPLATE_NOT_FOUND');
  const errors: FieldError[] = [];
  const name = input.name ?? current.name;
  if (input.name !== undefined) checkName(rules, input.name, current.id, errors);
  const patterns = input.patterns ? checkPatterns(input.patterns, formatOf(rules), errors) : current.patterns;
  if (errors.length > 0) throw fieldErrors(errors);

  const makeDefault = input.isDefault === true;
  const templates = rules.templates.map((t) =>
    t.id === current.id
      ? { _id: t.id, name, nameKey: nameKeyOf(name), patterns, isDefault: makeDefault || t.isDefault }
      : {
          _id: t.id,
          name: t.name,
          nameKey: nameKeyOf(t.name),
          patterns: t.patterns,
          isDefault: makeDefault ? false : t.isDefault,
        },
  );
  return save(
    input.workspaceId,
    input.rev,
    { $set: { templates } },
    {
      actor: input.actor,
      metadata: {
        template: {
          action: 'updated',
          id: current.id,
          changes: changesBetween(current as unknown as UtmRulesView, { name, patterns }),
          ...(makeDefault ? { setDefault: true } : {}),
        },
      },
    },
  );
}

/** BR-29.2: assets that used the template keep their values. */
export async function deleteUtmTemplate(input: {
  workspaceId: string;
  rev: number;
  templateId: string;
  actor: AuditActor;
}): Promise<UtmRulesView> {
  const rules = toView(await loadRules(input.workspaceId));
  const current = rules.templates.find((t) => t.id === input.templateId);
  if (!current) throw notFound('UTM_TEMPLATE_NOT_FOUND');
  const rest = rules.templates.filter((t) => t.id !== current.id);
  // One default per workspace: if the default goes, the first remaining template takes over.
  const templates = rest.map((t, i) => ({
    _id: t.id,
    name: t.name,
    nameKey: nameKeyOf(t.name),
    patterns: t.patterns,
    isDefault: current.isDefault ? i === 0 : t.isDefault,
  }));
  return save(
    input.workspaceId,
    input.rev,
    { $set: { templates } },
    {
      actor: input.actor,
      metadata: { template: { action: 'deleted', id: current.id, name: current.name } },
    },
  );
}
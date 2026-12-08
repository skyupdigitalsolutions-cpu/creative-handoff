// File: src/shared/schemas/assets.ts

import { z } from 'zod';

import { FILE_KINDS, PROCESSING_STATES, REVIEW_STATES } from '../enums/index.js';

import { recordIdField, revField, shortNameField } from './fields.js';
import { tagNameField } from './projects.js';

/** Request shapes for asset endpoints (P-22 to P-24, P-27, P-28). */

export const AssetParams = z.object({ slug: z.string(), assetId: recordIdField });
export const VersionParams = AssetParams.extend({ versionId: recordIdField });
export const ProjectAssetsParams = z.object({ slug: z.string(), projectId: recordIdField });

export const ASSET_SORTS = ['newest', 'oldest', 'name', 'updated'] as const;

/** "a,b,c" or repeated ?x=a&x=b → ['a', 'b', 'c']. */
const listParam = <T extends z.ZodType>(item: T) =>
  z.preprocess((v) => (typeof v === 'string' ? v.split(',').filter(Boolean) : v), z.array(item).max(50));

/** P-24 library: search, filters, sort, page. Everything lives in the URL (G-14). */
export const ListAssetsQuery = z.object({
  q: z.string().trim().max(100, { error: 'FD-32' }).optional(),
  folderId: z.union([recordIdField, z.literal('root')]).optional(),
  tagIds: listParam(recordIdField).optional(),
  kind: listParam(z.enum(FILE_KINDS)).optional(),
  processingState: listParam(z.enum(PROCESSING_STATES)).optional(),
  reviewState: listParam(z.enum(REVIEW_STATES)).optional(),
  uploadedBy: recordIdField.optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  sort: z.enum(ASSET_SORTS).default('newest'),
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** P-27 rename (asset name rule from P-25: 1–200 characters, FF-04). */
export const RenameAssetBody = z.object({
  rev: revField,
  name: shortNameField('Asset name', 1, 200),
});

const assetIdsField = z.array(recordIdField).min(1).max(200);

/** P-27 move to folder; null = project root. */
export const MoveAssetsBody = z.object({
  assetIds: assetIdsField,
  folderId: recordIdField.nullable(),
});

/** P-27 add / remove tags (FF-15, at most CFG-22 per asset). */
export const TagAssetsBody = z
  .object({
    assetIds: assetIdsField,
    add: z.array(tagNameField).max(50).default([]),
    remove: z.array(tagNameField).max(50).default([]),
  })
  .refine((b) => b.add.length + b.remove.length > 0, { error: 'GEN-09', path: ['add'] });

// ---------- P-25 details, P-26 bulk edit ----------
// Exact rules and messages are applied in the service (shared by both), so these only check
// the shape and keep sizes sane.

const text = (max: number) => z.string().max(max);
const nullableText = (max: number) => z.string().max(max).nullable();

const detailFields = {
  name: text(1000).optional(),
  headline: text(5000).optional(),
  primaryText: text(20_000).optional(),
  description: text(5000).optional(),
  cta: nullableText(100).optional(),
  ctaOther: nullableText(1000).optional(),
  landingUrl: text(5000).optional(),
  language: nullableText(100).optional(),
  platforms: z.array(text(100)).max(50).optional(),
  format: nullableText(100).optional(),
};

export const UpdateDetailsBody = z.object({
  rev: revField,
  ...detailFields,
  tags: z.array(text(200)).max(200).optional(),
  internalNotes: text(20_000).optional(),
  customFields: z
    .array(z.object({ name: text(500), value: text(5000).default('') }))
    .max(200)
    .optional(),
  manualMedia: z
    .object({
      width: z.number().nullable().optional(),
      height: z.number().nullable().optional(),
      durationSec: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
  /** Set by the AD-01 dialog (BR-25.4). */
  confirmResetApproval: z.boolean().default(false),
});

export const BulkRowsQuery = z.object({
  ids: z.preprocess(
    (v) => (typeof v === 'string' ? v.split(',').filter(Boolean) : v),
    z.array(recordIdField).min(1).max(1000),
  ),
});

const utmCell = text(1000).optional();

/** BR-26.2: only these columns are read; anything else in `changes` is dropped. */
export const BulkEditBody = z.object({
  rows: z
    .array(
      z.object({
        assetId: recordIdField,
        rev: revField,
        changes: z.object({
          ...detailFields,
          tags: z.union([z.array(text(200)).max(200), text(5000)]).optional(),
          utm_source: utmCell,
          utm_medium: utmCell,
          utm_campaign: utmCell,
          utm_content: utmCell,
          utm_term: utmCell,
        }),
      }),
    )
    .min(1)
    .max(1000),
  /** BE-06: the user chose Save anyway. */
  confirmWarnings: z.boolean().default(false),
  /** BE-05: the user chose Save and send back to review. */
  confirmResetApproval: z.boolean().default(false),
});
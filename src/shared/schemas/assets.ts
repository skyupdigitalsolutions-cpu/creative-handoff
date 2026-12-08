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
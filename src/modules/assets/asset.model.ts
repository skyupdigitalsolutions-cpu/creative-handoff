// File: src/modules/assets/asset.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { revisionPlugin } from '../../database/plugins/revision.plugin.js';
import { softDeletePlugin } from '../../database/plugins/soft-delete.plugin.js';
import { tenantPlugin } from '../../database/plugins/tenant.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';
import {
  AD_FORMATS,
  AD_LANGUAGES,
  AD_PLATFORMS,
  ASSET_STATES,
  CTA_OPTIONS,
  FILE_KINDS,
  PROCESSING_STATES,
  REVIEW_STATES,
} from '../../shared/enums/index.js';

/**
 * Asset (BPD §4.1): one creative in a project, with numbered versions. Created by the first
 * completed upload (P-21). Campaign details (P-25) belong to the asset, not a version, so a new
 * version keeps them (BR-25.2); so does the saved UTM link (P-30).
 *
 * `currentVersionId` follows the current-version rule (BPD §4.6): the highest-numbered
 * version that is Available (with or without preview). Until one is, it stays null and the
 * asset shows its newest version's processing state.
 *
 * Library fields (P-24) copied from the newest version so the list can filter, sort and page
 * in one query: `fileKind`, `latestProcessingState`, `reviewState` (of the current version),
 * `fileNames` (every version's original file name, for search) and `nameKey` (lower-case name,
 * for the A–Z sort).
 */
const CustomFieldSchema = new Schema(
  { name: { type: String, required: true }, value: { type: String, default: '' } },
  { _id: false },
);

const ManualMediaSchema = new Schema(
  {
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    durationSec: { type: Number, default: null },
  },
  { _id: false },
);

const DetailsSchema = new Schema(
  {
    headline: { type: String, default: '' },
    primaryText: { type: String, default: '' },
    description: { type: String, default: '' },
    cta: { type: String, enum: [...CTA_OPTIONS, null], default: null },
    /** Custom CTA text when cta is "Other" (1–30 characters). */
    ctaOther: { type: String, default: null },
    landingUrl: { type: String, default: '' },
    language: { type: String, enum: [...AD_LANGUAGES, null], default: null },
    platforms: { type: [{ type: String, enum: AD_PLATFORMS }], default: [] },
    format: { type: String, enum: [...AD_FORMATS, null], default: null },
    /** Team only: never shown to reviewers or exported by default. */
    internalNotes: { type: String, default: '' },
    customFields: { type: [CustomFieldSchema], default: [] },
    /** Entered by hand only for files with no preview (FF-23). */
    manualMedia: { type: ManualMediaSchema, default: null },
  },
  { _id: false },
);

const UtmSchema = new Schema(
  {
    utm_source: { type: String, default: '' },
    utm_medium: { type: String, default: '' },
    utm_campaign: { type: String, default: '' },
    utm_content: { type: String, default: '' },
    utm_term: { type: String, default: '' },
    finalUrl: { type: String, default: '' },
    templateId: { type: String, default: null },
    savedAt: { type: Date, default: null },
    savedBy: { type: String, default: null },
  },
  { _id: false },
);

const AssetSchema = new Schema(
  {
    _id: idField('ast'),
    workspaceId: { type: String, required: true, immutable: true },
    projectId: { type: String, required: true },
    folderId: { type: String, default: null },
    name: { type: String, required: true, trim: true },
    nameKey: { type: String, required: true },
    fileKind: { type: String, enum: FILE_KINDS, required: true, default: 'source' },
    fileNames: { type: [{ type: String }], default: [] },
    latestProcessingState: { type: String, enum: PROCESSING_STATES, default: 'uploaded' },
    /** The current version's review state (§4.7): the library badge and filter (AC-24.1). */
    reviewState: { type: String, enum: REVIEW_STATES, default: 'not_in_review' },
    tagIds: { type: [{ type: String }], default: [] },
    details: { type: DetailsSchema, default: () => ({}) },
    utm: { type: UtmSchema, default: null },
    /** The 5 saved UTM values joined, for the duplicate check (BR-30.4). */
    utmKey: { type: String, default: null },
    currentVersionId: { type: String, default: null },
    latestVersionId: { type: String, default: null },
    latestVersionNumber: { type: Number, default: 0 },
    state: { type: String, enum: ASSET_STATES, default: 'active', required: true },
    createdBy: { type: String, required: true },
    trashedAt: { type: Date, default: null },
    trashedBy: { type: String, default: null },
    previousState: { type: String, default: null },
    rev: { type: Number, default: 0, min: 0 },
  },
  { ...baseSchemaOptions, collection: 'assets' },
);

AssetSchema.plugin(tenantPlugin, { index: false });
AssetSchema.plugin(revisionPlugin);
AssetSchema.plugin(softDeletePlugin);

// PRD §12: assets: workspaceId; projectId; workspaceId + createdAt; workspaceId + status.
AssetSchema.index({ workspaceId: 1, projectId: 1, state: 1, createdAt: -1 });
AssetSchema.index({ workspaceId: 1, createdAt: -1 });
AssetSchema.index({ workspaceId: 1, state: 1 });
AssetSchema.index({ workspaceId: 1, projectId: 1, folderId: 1 });
AssetSchema.index({ workspaceId: 1, tagIds: 1 });
// Library sorts within a project (P-24 step 5); the default "Newest first" uses the first index.
AssetSchema.index({ workspaceId: 1, projectId: 1, state: 1, nameKey: 1, _id: 1 });
AssetSchema.index({ workspaceId: 1, projectId: 1, state: 1, updatedAt: -1, _id: -1 });
// UTM duplicate check (UT-10).
AssetSchema.index(
  { workspaceId: 1, utmKey: 1 },
  { partialFilterExpression: { utmKey: { $type: 'string' } } },
);
// Trash purge (P-28 step 4).
AssetSchema.index({ state: 1, trashedAt: 1 }, { partialFilterExpression: { state: 'in_trash' } });

export type AssetDoc = InferSchemaType<typeof AssetSchema> & { _id: string };

export const Asset = model('Asset', AssetSchema);
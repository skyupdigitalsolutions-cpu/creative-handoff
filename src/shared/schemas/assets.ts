// File: src/shared/schemas/assets.ts

import { z } from 'zod';

import { recordIdField } from './fields.js';

/** Request shapes for asset endpoints. Week 2 Day 3: version status and retries (P-22, P-23). */

export const VersionParams = z.object({ slug: z.string(), assetId: recordIdField, versionId: recordIdField });
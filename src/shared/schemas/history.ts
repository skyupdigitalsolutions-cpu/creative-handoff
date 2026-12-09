// File: src/shared/schemas/history.ts

import { z } from 'zod';

import { HISTORY_EVENT_TYPES } from '../enums/index.js';

import { recordIdField } from './fields.js';

/** P-42: History tab filters (by version and event type) and "Load more". */
export const HistoryQuery = z.object({
  versionId: recordIdField.optional(),
  /** "decision,version_uploaded" or repeated ?types=…; leave out for every type. */
  types: z
    .preprocess(
      (v) => (typeof v === 'string' ? v.split(',').filter(Boolean) : v),
      z.array(z.enum(HISTORY_EVENT_TYPES)).max(HISTORY_EVENT_TYPES.length),
    )
    .optional(),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export type HistoryQueryInput = z.infer<typeof HistoryQuery>;
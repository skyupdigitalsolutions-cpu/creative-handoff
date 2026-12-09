// File: src/modules/history/history.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { HISTORY_EVENT_TYPES, PROCESSING_STATES, REVIEW_STATES } from '../../shared/enums/index.js';
import { HistoryQuery } from '../../shared/schemas/history.js';
import { bearerAuth } from '../workspaces/workspace-context.openapi.js';

const security = [{ [bearerAuth.name]: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const Notice = z.object({ messageId: z.string(), message: z.string() });

const HistoryVersion = z.object({
  id: z.string(),
  number: z.number().int(),
  label: z.string(),
  fileName: z.string(),
  sizeBytes: z.number().int(),
  processingState: z.enum(PROCESSING_STATES),
  reviewState: z.enum(REVIEW_STATES),
  isCurrent: z.boolean(),
  isSuperseded: z.boolean(),
  uploadedBy: z.object({ id: z.string(), name: z.string() }),
  createdAt: z.string(),
  createdAtIst: z.string(),
});

const HistoryEvent = registry.register(
  'HistoryEvent',
  z.object({
    id: z.string(),
    type: z.enum(HISTORY_EVENT_TYPES),
    action: z.string(),
    at: z.string(),
    atIst: z.string().openapi({ example: '08 Dec 2026, 3:42 PM' }),
    version: z
      .object({ id: z.string(), number: z.number().int().nullable(), label: z.string().nullable() })
      .nullable(),
    actor: z.object({
      type: z.enum(['user', 'guest', 'system', 'platform_admin']),
      id: z.string().nullable(),
      name: z.string(),
    }),
    data: z.record(z.string(), z.unknown()).openapi({
      description:
        'version_uploaded: fileName, sizeBytes · version_current: previousNumber · processing: result (blocked | scan_failed), fileName, threat · review_link: change (added | removed), reason, link {id, name} · details_reset: fields, newState · utm_saved: values, finalUrl, source',
    }),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/assets/{assetId}/history',
  tags: ['Assets'],
  summary:
    'History tab (P-42): versions with Open this version, and a timeline newest first, filtered by version and event type. Read-only (BR-42.1); times in IST (BR-42.2). Owner and Admin can also read assets in Trash.',
  security,
  request: { params: z.object({ slug: z.string(), assetId: z.string() }), query: HistoryQuery },
  responses: {
    200: {
      description:
        'History. notice is HI-01 when there is nothing yet; partialError is GEN-99 when part of it could not be read (BP-17).',
      ...json(
        z.object({
          asset: z.object({ id: z.string(), name: z.string(), state: z.enum(['active', 'in_trash']) }),
          versions: z.array(HistoryVersion),
          events: z.array(HistoryEvent),
          nextCursor: z.string().nullable(),
          notice: Notice.nullable(),
          partialError: Notice.extend({ params: z.record(z.string(), z.string()) }).nullable(),
        }),
      ),
    },
    404: errorResponses[404],
  },
});
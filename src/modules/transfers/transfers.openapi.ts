// File: src/modules/transfers/transfers.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { TRANSFER_FILE_STATES, TRANSFER_STATES } from '../../shared/enums/index.js';
import { PartUrlsBody, ReportAbuseBody, StartTransferBody } from '../../shared/schemas/transfers.js';

const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const tags = ['Public transfer'];
const Notice = z.object({
  messageId: z.string(),
  message: z.string(),
  params: z.record(z.string(), z.unknown()),
});
const PartUrl = z.object({ partNumber: z.number().int(), url: z.string() });
const keyHeader = z.object({
  'x-transfer-key': z
    .string()
    .openapi({ description: 'The private manage token returned by POST /transfers.' }),
});
const transferParams = z.object({ transferId: z.string() });
const fileParams = transferParams.extend({ fileId: z.string() });
const linkParams = z.object({
  token: z.string().openapi({ description: '64 hex characters from the download link.' }),
});
const notAvailable = { ...errorResponses[404], description: 'TR-11 unknown or deleted' };

registry.registerPath({
  method: 'get',
  path: '/transfers/rules',
  tags,
  summary: 'Limits, allowed types, TR-01 text and the TR-15 checkbox label for the send page.',
  responses: {
    200: {
      description: 'Rules',
      ...json(
        z.object({
          maxFiles: z.number().int(),
          maxTotalBytes: z.number().int(),
          expiryDays: z.number().int(),
          maxDownloads: z.number().int(),
          allowedTypes: z.array(z.string()),
          partSize: z.number().int(),
          notice: Notice,
          consentLabel: z.string(),
        }),
      ),
    },
  },
});

registry.registerPath({
  method: 'post',
  path: '/transfers',
  tags,
  summary:
    'Start a transfer (P-48 step 3): consent, human check, per-IP limits, file rules. Returns the manage token (keep it: needed for every later sender call) and part upload addresses.',
  request: { body: json(StartTransferBody) },
  responses: {
    201: {
      description: 'Uploading',
      ...json(
        z.object({
          transferId: z.string(),
          manageToken: z.string(),
          uploadExpiresAt: z.string(),
          files: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              sizeBytes: z.number().int(),
              partSize: z.number().int(),
              partCount: z.number().int(),
              parts: z.array(PartUrl),
            }),
          ),
        }),
      ),
    },
    400: { ...errorResponses[400], description: 'TR-05 human check failed' },
    422: {
      ...errorResponses[400],
      description: 'TR-16 consent; TR-02 total; TR-03 count; FD-17/18/19/20 a file',
    },
    429: { ...errorResponses[429], description: 'TR-04 daily limit; GEN-04 too many requests' },
    503: { description: 'TR-05: the human check service could not be reached' },
  },
});

const SenderFile = z.object({
  id: z.string(),
  name: z.string(),
  sizeBytes: z.number().int(),
  state: z.enum(TRANSFER_FILE_STATES),
  partSize: z.number().int(),
  partCount: z.number().int(),
  uploadedParts: z.array(z.number().int()),
});

registry.registerPath({
  method: 'get',
  path: '/transfers/{transferId}',
  tags,
  summary: "Sender's view, including parts already uploaded (resume after a refresh).",
  request: { params: transferParams, headers: keyHeader },
  responses: {
    200: {
      description: 'Transfer',
      ...json(
        z.object({
          transfer: z.object({
            id: z.string(),
            state: z.enum(TRANSFER_STATES),
            totalBytes: z.number().int(),
            uploadExpiresAt: z.string(),
            expiresAt: z.string().nullable(),
            downloadCount: z.number().int(),
            files: z.array(SenderFile),
          }),
        }),
      ),
    },
    404: notAvailable,
  },
});

registry.registerPath({
  method: 'post',
  path: '/transfers/{transferId}/files/{fileId}/part-urls',
  tags,
  summary: 'Fresh part addresses (default: every part not yet uploaded).',
  request: { params: fileParams, headers: keyHeader, body: json(PartUrlsBody) },
  responses: {
    200: {
      description: 'Addresses',
      ...json(z.object({ parts: z.array(PartUrl), uploadedParts: z.array(z.number().int()) })),
    },
    404: notAvailable,
    410: { ...errorResponses[404], description: 'UP-10 upload window (CFG-30) ended' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/transfers/{transferId}/files/{fileId}/complete',
  tags,
  summary: 'One file is fully uploaded: size and real-type checks.',
  request: { params: fileParams, headers: keyHeader },
  responses: {
    200: {
      description: 'Uploaded',
      ...json(z.object({ file: z.object({ id: z.string(), state: z.enum(TRANSFER_FILE_STATES) }) })),
    },
    404: notAvailable,
    409: { ...errorResponses[409], description: 'UP-06 parts missing' },
    422: {
      ...errorResponses[400],
      description: 'UP-16 size mismatch; FD-17 real type differs (file dropped)',
    },
  },
});

registry.registerPath({
  method: 'post',
  path: '/transfers/{transferId}/finish',
  tags,
  summary:
    'All files uploaded: scanning starts; returns the download link and private manage link (TR-06, TR-07). Repeating returns the same links.',
  request: { params: transferParams, headers: keyHeader },
  responses: {
    200: {
      description: 'Links',
      ...json(
        z.object({
          transferId: z.string(),
          downloadLink: z.string(),
          manageLink: z.string(),
          expiresAt: z.string(),
          notices: z.array(Notice),
        }),
      ),
    },
    404: notAvailable,
    409: { ...errorResponses[409], description: 'UP-06 a file is still uploading' },
  },
});

registry.registerPath({
  method: 'delete',
  path: '/transfers/{transferId}',
  tags,
  summary: 'Delete early with the manage token, or cancel an unfinished send (TR-13).',
  request: { params: transferParams, headers: keyHeader },
  responses: {
    200: { description: 'TR-13', ...json(z.object({ messageId: z.string(), message: z.string() })) },
    404: notAvailable,
  },
});

registry.registerPath({
  method: 'get',
  path: '/transfers/links/{token}',
  tags,
  summary:
    'Download page (P-49): message, files and notices (TR-08, TR-09, TR-12, TR-14). Poll every refreshSec while checking.',
  request: { params: linkParams },
  responses: {
    200: {
      description: 'Transfer',
      ...json(
        z.object({
          transfer: z.object({
            id: z.string(),
            state: z.enum(TRANSFER_STATES),
            message: z.string().nullable(),
            expiresAt: z.string().nullable(),
            files: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                sizeBytes: z.number().int(),
                status: z.enum(['checking', 'ready', 'removed']),
              }),
            ),
            canDownload: z.boolean(),
            notices: z.array(Notice),
            refreshSec: z.number().int().nullable(),
          }),
        }),
      ),
    },
    404: notAvailable,
    410: { ...errorResponses[404], description: 'TR-10 expired' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/transfers/links/{token}/files/{fileId}/download',
  tags,
  summary:
    'Short-lived download address (CFG-31). Each address issued counts toward the CFG-59 download limit.',
  request: { params: linkParams.extend({ fileId: z.string() }) },
  responses: {
    200: {
      description: 'Address',
      ...json(
        z.object({
          url: z.string(),
          fileName: z.string(),
          sizeBytes: z.number().int(),
          expiresAt: z.string(),
        }),
      ),
    },
    404: notAvailable,
    409: { ...errorResponses[409], description: 'TR-08 still being checked; TR-14 blocked' },
    410: { ...errorResponses[404], description: 'TR-10 expired' },
    429: { ...errorResponses[429], description: 'TR-12 download limit reached' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/transfers/links/{token}/report',
  tags,
  summary: 'Report abuse: emails support with the transfer ID (BR-48.3).',
  request: { params: linkParams, body: json(ReportAbuseBody) },
  responses: {
    202: { description: 'Received', ...json(z.object({ received: z.boolean() })) },
    404: notAvailable,
    429: errorResponses[429],
  },
});
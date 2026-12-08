// File: src/modules/transfers/transfers.controller.ts

import type { Request, RequestHandler } from 'express';

import { validated } from '../../middleware/validate.js';
import { clientIp } from '../../middleware/rate-limit.js';
import { formatMessage } from '../../shared/messages/index.js';
import {
  LinkFileParams,
  LinkParams,
  PartUrlsBody,
  ReportAbuseBody,
  StartTransferBody,
  TransferFileParams,
  TransferParams,
} from '../../shared/schemas/transfers.js';
import { actorFromRequest } from '../audit/audit.service.js';

import {
  completeTransferFile,
  createTransferDownload,
  deleteTransfer,
  finishTransfer,
  getRecipientView,
  getSenderView,
  renewTransferPartUrls,
  reportTransferAbuse,
  startTransfer,
  transferRules,
} from './transfer.service.js';

/** The sender's private manage token travels in this header, never in the URL (BR-48.1). */
export const MANAGE_TOKEN_HEADER = 'x-transfer-key';
const manageToken = (req: Request) => req.get(MANAGE_TOKEN_HEADER) ?? undefined;

// ---------- P-48 send ----------

/** GET /transfers/rules — TR-01 text, limits and allowed types for the send page. */
export const rulesHandler: RequestHandler = (_req, res) => {
  res.json(transferRules());
};

/** POST /transfers — checks, creates the transfer and one multipart upload per file. */
export const startHandler = validated({ body: StartTransferBody }, async ({ body }, req, res) => {
  const result = await startTransfer({ ...body, ip: clientIp(req) });
  res.status(201).json(result);
});

/** GET /transfers/:transferId — sender's view (resume after refresh: parts already stored). */
export const senderViewHandler = validated({ params: TransferParams }, async ({ params }, req, res) => {
  res.json({ transfer: await getSenderView(params.transferId, manageToken(req)) });
});

/** POST /transfers/:transferId/files/:fileId/part-urls — fresh part addresses. */
export const partUrlsHandler = validated(
  { params: TransferFileParams, body: PartUrlsBody },
  async ({ params, body }, req, res) => {
    res.json(
      await renewTransferPartUrls(params.transferId, manageToken(req), params.fileId, body.partNumbers),
    );
  },
);

/** POST /transfers/:transferId/files/:fileId/complete — one file is fully uploaded. */
export const completeFileHandler = validated({ params: TransferFileParams }, async ({ params }, req, res) => {
  res.json({ file: await completeTransferFile(params.transferId, manageToken(req), params.fileId) });
});

/** POST /transfers/:transferId/finish — TR-06 and TR-07 with the two links. */
export const finishHandler = validated({ params: TransferParams }, async ({ params }, req, res) => {
  res.json(await finishTransfer(params.transferId, manageToken(req), actorFromRequest(req)));
});

/** DELETE /transfers/:transferId — TR-13 (also cancels an unfinished send). */
export const deleteHandler = validated({ params: TransferParams }, async ({ params }, req, res) => {
  await deleteTransfer(params.transferId, manageToken(req), actorFromRequest(req));
  res.json({ messageId: 'TR-13', message: formatMessage('TR-13') });
});

// ---------- P-49 receive ----------

/** GET /transfers/links/:token — the download page. */
export const recipientViewHandler = validated({ params: LinkParams }, async ({ params }, _req, res) => {
  res.json({ transfer: await getRecipientView(params.token) });
});

/** POST /transfers/links/:token/files/:fileId/download — short-lived address (CFG-31). */
export const downloadHandler = validated({ params: LinkFileParams }, async ({ params }, req, res) => {
  res.json(await createTransferDownload(params.token, params.fileId, actorFromRequest(req)));
});

/** POST /transfers/links/:token/report — "Report abuse" (BR-48.3). */
export const reportHandler = validated(
  { params: LinkParams, body: ReportAbuseBody },
  async ({ params, body }, req, res) => {
    await reportTransferAbuse(params.token, body.details, clientIp(req));
    res.status(202).json({ received: true });
  },
);
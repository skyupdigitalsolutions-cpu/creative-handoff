// File: src/modules/transfers/transfers.routes.ts

import { Router, type RequestHandler } from 'express';

import { cfg } from '../../config/cfg.service.js';
import { clientIp, guestRateLimit, rateLimit } from '../../middleware/rate-limit.js';

import {
  completeFileHandler,
  deleteHandler,
  downloadHandler,
  finishHandler,
  partUrlsHandler,
  recipientViewHandler,
  reportHandler,
  rulesHandler,
  senderViewHandler,
  startHandler,
} from './transfers.controller.js';

/** Public pages must never appear in search results (BR-48.3). */
const noIndex: RequestHandler = (_req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
};

/** CFG-06 per IP per hour on starting transfers; the daily TR-04 limit is checked in the service. */
const startLimit = rateLimit({
  name: 'transfer-start',
  points: () => cfg.get('CFG-06'),
  durationSec: 3600,
  key: (req) => `ip:${clientIp(req)}`,
  failOpen: false,
});

const reportLimit = rateLimit({
  name: 'transfer-report',
  points: 5,
  durationSec: 3600,
  key: (req) => `ip:${clientIp(req)}`,
  failOpen: false,
});

/**
 * /api/v1/transfers — Public Quick Transfer (P-48, P-49). No account needed.
 *   Sender:    rules, start, status, part-urls, complete, finish, delete (X-Transfer-Key header)
 *   Recipient: /links/:token, download, report
 */
export function createTransfersRouter(): Router {
  const router = Router();
  router.use(noIndex, guestRateLimit);

  router.get('/rules', rulesHandler);
  router.post('/', startLimit, startHandler);

  router.get('/links/:token', recipientViewHandler);
  router.post('/links/:token/files/:fileId/download', downloadHandler);
  router.post('/links/:token/report', reportLimit, reportHandler);

  router.get('/:transferId', senderViewHandler);
  router.post('/:transferId/files/:fileId/part-urls', partUrlsHandler);
  router.post('/:transferId/files/:fileId/complete', completeFileHandler);
  router.post('/:transferId/finish', finishHandler);
  router.delete('/:transferId', deleteHandler);
  return router;
}
// File: src/lib/email/index.ts

import { env } from '../../config/env.js';

import type { EmailMessage, EmailTransport } from './email.types.js';
import { consoleTransport, createSmtpTransport, memoryTransport } from './transports.js';

export type { EmailMessage } from './email.types.js';
export { memoryTransport } from './transports.js';

let transport: EmailTransport | undefined;

function getTransport(): EmailTransport {
  if (!transport) {
    if (env.EMAIL_TRANSPORT === 'smtp') transport = createSmtpTransport();
    else if (env.EMAIL_TRANSPORT === 'memory') transport = memoryTransport;
    else transport = consoleTransport;
  }
  return transport;
}

/**
 * Sends one email immediately. Business code should NOT call this directly: put an
 * 'email.send' event in the outbox inside the transaction instead, so an email provider
 * failure can never undo or block a saved change. The notifications worker calls this.
 */
export async function sendEmail(message: EmailMessage): Promise<void> {
  await getTransport().send(message);
}

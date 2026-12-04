// File: src/lib/email/transports.ts

import nodemailer from 'nodemailer';

import { env } from '../../config/env.js';
import { logger } from '../logger.js';

import type { EmailMessage, EmailTransport } from './email.types.js';

/** Local development: prints the email (including OTP codes) to the API/worker log. */
export const consoleTransport: EmailTransport = {
  name: 'console',
  send(message) {
    logger.info(
      { email: { to: message.to, subject: message.subject, tag: message.tag } },
      `\n──── EMAIL (console transport) ────\nTo: ${message.to}\nSubject: ${message.subject}\n\n${message.text}\n──────────────────────────────────`,
    );
    return Promise.resolve();
  },
};

/** Tests: keeps sent emails in memory so tests can read them. */
const sent: EmailMessage[] = [];
export const memoryTransport: EmailTransport & { sent: EmailMessage[]; clear(): void } = {
  name: 'memory',
  sent,
  send(message) {
    sent.push(message);
    return Promise.resolve();
  },
  clear() {
    sent.length = 0;
  },
};

/** Real delivery through any SMTP provider (e.g. Amazon SES SMTP in Mumbai). */
export function createSmtpTransport(): EmailTransport {
  const transporter = nodemailer.createTransport({
    host: env.EMAIL_HOST,
    port: env.EMAIL_PORT,
    secure: env.EMAIL_PORT === 465,
    auth: env.EMAIL_USER ? { user: env.EMAIL_USER, pass: env.EMAIL_PASSWORD } : undefined,
  });
  return {
    name: 'smtp',
    async send(message) {
      await transporter.sendMail({
        from: env.EMAIL_FROM,
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
        headers: message.tag ? { 'X-CHH-Tag': message.tag } : {},
      });
    },
  };
}

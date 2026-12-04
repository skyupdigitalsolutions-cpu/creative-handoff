// File: src/modules/members/invitation.email.ts

import { allowedOrigins } from '../../config/env.js';
import type { EmailMessage } from '../../lib/email/index.js';
import { formatIstDateTime } from '../../utils/dates.js';

/** Accept link opened in the web app: /invite/<invitationId>.<secret> */
export function acceptUrl(token: string): string {
  const base = allowedOrigins[0] ?? 'http://localhost:5173';
  return `${base}/invite/${encodeURIComponent(token)}`;
}

export const roleLabel = (role: string): string =>
  role === 'admin' ? 'Admin' : role === 'owner' ? 'Owner' : 'Member';

/**
 * Invitation email (BR-09.2): workspace, inviter, role, expiry in IST and the personal message
 * as plain text only (no HTML from users).
 */
export function invitationEmail(input: {
  to: string;
  workspaceName: string;
  inviterName: string;
  role: string;
  expiresAt: Date;
  message: string | null;
  token: string;
}): EmailMessage {
  const lines = [
    `${input.inviterName} invited you to join ${input.workspaceName} on Creative Handoff Hub as ${roleLabel(input.role)}.`,
    '',
  ];
  if (input.message) lines.push(`Message from ${input.inviterName}:`, input.message, '');
  lines.push(
    'Accept the invitation:',
    acceptUrl(input.token),
    '',
    `This invitation expires on ${formatIstDateTime(input.expiresAt)} IST.`,
    '',
    "If you weren't expecting this, you can ignore this email.",
  );
  return {
    to: input.to,
    subject: `${input.inviterName} invited you to ${input.workspaceName}`,
    text: lines.join('\n'),
    tag: 'invitation',
  };
}

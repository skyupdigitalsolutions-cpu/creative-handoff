// File: src/shared/schemas/workspaces.ts

import { z } from 'zod';

import { OTP_LENGTH } from './auth.js';
import {
  colourField,
  emailField,
  longTextField,
  msg,
  otpCodeField,
  recordIdField,
  shortNameField,
} from './fields.js';

/** Request bodies for workspaces and members (P-07 to P-14). */

export const WORKSPACE_NAME_MIN = 3;
export const WORKSPACE_NAME_MAX = 50;
export const DEFAULT_BRAND_COLOUR = '#1A73E8';

export const workspaceNameField = shortNameField('Workspace name', WORKSPACE_NAME_MIN, WORKSPACE_NAME_MAX);

export const CreateWorkspaceBody = z.object({
  name: workspaceNameField,
  brandColour: colourField.optional(),
});

/**
 * P-08. Review defaults are bounded again on the server with CFG-46 (it can change at runtime),
 * so the schema only checks the type here.
 */
export const UpdateWorkspaceSettingsBody = z.object({
  rev: z.number({ error: 'GEN-09' }).int().min(0),
  name: workspaceNameField.optional(),
  brandColour: colourField.nullable().optional(),
  reviewDefaults: z
    .object({
      defaultLinkExpiryDays: z
        .number({ error: msg('FD-29', { min: 1, max: 90 }) })
        .int()
        .optional(),
      downloadsAllowedByDefault: z.boolean().optional(),
      reviewersSeeOlderVersions: z.boolean().optional(),
      autoTaskOnChangesRequested: z.boolean().optional(),
    })
    .optional(),
});

export const INVITABLE_ROLES = ['member', 'admin'] as const;

export const InviteMemberBody = z.object({
  email: emailField,
  role: z.enum(INVITABLE_ROLES, { error: msg('FD-23', { field: 'role' }) }).default('member'),
  message: longTextField('Personal message', 300).optional(),
});

export const ChangeRoleBody = z.object({
  role: z.enum(INVITABLE_ROLES, { error: msg('FD-23', { field: 'role' }) }),
});

export const MembershipIdParams = z.object({ slug: z.string(), membershipId: recordIdField });
export const InvitationIdParams = z.object({ slug: z.string(), invitationId: recordIdField });

export const AcceptInvitationBody = z.object({ token: z.string().min(10).max(200) });
export const MyInvitationParams = z.object({ invitationId: recordIdField });

export const OwnershipCodeBody = z.object({
  newOwnerMembershipId: z.string({ error: 'WS-09' }).min(1, { error: 'WS-09' }),
  confirmName: z.string({ error: 'WS-06' }),
});

export const OwnershipTransferBody = OwnershipCodeBody.extend({ code: otpCodeField(OTP_LENGTH) });

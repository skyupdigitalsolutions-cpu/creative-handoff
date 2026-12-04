// File: src/modules/members/members.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { ROLES } from '../../shared/enums/index.js';
import {
  AcceptInvitationBody,
  ChangeRoleBody,
  InviteMemberBody,
  OwnershipCodeBody,
  OwnershipTransferBody,
} from '../../shared/schemas/workspaces.js';
import { bearerAuth } from '../workspaces/workspace-context.openapi.js';

const security = [{ [bearerAuth.name]: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const Message = z.object({
  messageId: z.string(),
  message: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
const slug = z.object({ slug: z.string() });
const memberParams = slug.extend({ membershipId: z.string() });
const invitationParams = slug.extend({ invitationId: z.string() });

const MemberSchema = registry.register(
  'Member',
  z.object({
    membershipId: z.string(),
    userId: z.string(),
    name: z.string(),
    email: z.string(),
    role: z.enum(ROLES),
    joinedAt: z.string().openapi({ format: 'date-time' }),
  }),
);

const InvitationSchema = registry.register(
  'Invitation',
  z.object({
    id: z.string(),
    email: z.string(),
    role: z.enum(['member', 'admin']),
    status: z.enum(['pending', 'expired']),
    invitedBy: z.object({ id: z.string(), name: z.string() }),
    lastSentAt: z.string().nullable().openapi({ format: 'date-time' }),
    expiresAt: z.string().openapi({ format: 'date-time' }),
  }),
);

const AcceptResultSchema = registry.register(
  'InvitationAccepted',
  z
    .object({
      workspace: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
      role: z.enum(ROLES),
    })
    .extend(Message.shape)
    .openapi({ description: 'MB-10 joined, or MB-11 already a member. Open workspace.slug.' }),
);

const acceptErrors = {
  403: { ...errorResponses[403], description: 'MB-09 signed in with a different email' },
  404: { ...errorResponses[404], description: 'MB-08 no longer valid' },
  409: { ...errorResponses[409], description: 'MB-20 member limit reached' },
  410: { ...errorResponses[404], description: 'MB-07 expired' },
};

// ---------- Members ----------

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/members',
  tags: ['Members'],
  summary: 'Active members (P-12)',
  security,
  request: { params: slug },
  responses: {
    200: { description: 'Members', ...json(z.object({ members: z.array(MemberSchema) })) },
    404: errorResponses[404],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/w/{slug}/members/{membershipId}/role',
  tags: ['Members'],
  summary: "Change a member's role (P-12, Owner only)",
  security,
  request: { params: memberParams, body: json(ChangeRoleBody) },
  responses: {
    200: { description: 'MB-16', ...json(Message) },
    403: errorResponses[403],
    404: errorResponses[404],
    409: { ...errorResponses[409], description: "MB-17 the Owner's role" },
  },
});

registry.registerPath({
  method: 'delete',
  path: '/w/{slug}/members/{membershipId}',
  tags: ['Members'],
  summary: 'Remove a member (P-12). Admins can remove Members; only the Owner can remove Admins.',
  security,
  request: { params: memberParams },
  responses: {
    200: { description: 'MB-15', ...json(Message) },
    403: errorResponses[403],
    404: errorResponses[404],
    409: { ...errorResponses[409], description: 'MB-17 the Owner' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/leave',
  tags: ['Members'],
  summary: 'Leave this workspace (P-13)',
  security,
  request: { params: slug },
  responses: {
    204: { description: 'Left' },
    409: { ...errorResponses[409], description: 'MB-19 the Owner cannot leave' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/ownership/code',
  tags: ['Members'],
  summary: 'Start transferring ownership: checks, then emails the Owner a code (P-14)',
  security,
  request: { params: slug, body: json(OwnershipCodeBody) },
  responses: {
    202: { description: 'Code sent (AU-01)', ...json(Message) },
    403: errorResponses[403],
    422: {
      ...errorResponses[400],
      description: 'WS-09 not an Admin; WS-06 name mismatch; WS-13 new owner at limit',
    },
    429: errorResponses[429],
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/ownership/transfer',
  tags: ['Members'],
  summary: 'Transfer ownership with the emailed code (P-14)',
  security,
  request: { params: slug, body: json(OwnershipTransferBody) },
  responses: {
    200: { description: 'WS-10', ...json(Message) },
    403: errorResponses[403],
    409: { ...errorResponses[409], description: 'Ownership changed meanwhile' },
    422: { ...errorResponses[400], description: 'WS-09 / WS-06 / WS-13 / AU-02 / AU-03' },
    429: { ...errorResponses[429], description: 'AU-04' },
  },
});

// ---------- Invitations ----------

registry.registerPath({
  method: 'get',
  path: '/w/{slug}/invitations',
  tags: ['Invitations'],
  summary: 'Pending and expired invitations (P-11)',
  security,
  request: { params: slug },
  responses: {
    200: { description: 'Invitations', ...json(z.object({ invitations: z.array(InvitationSchema) })) },
  },
});

registry.registerPath({
  method: 'post',
  path: '/w/{slug}/invitations',
  tags: ['Invitations'],
  summary: 'Invite a member (P-09). Admin role only when the Owner invites.',
  security,
  request: { params: slug, body: json(InviteMemberBody) },
  responses: {
    201: { description: 'MB-05', ...json(z.object({ invitation: InvitationSchema }).extend(Message.shape)) },
    400: errorResponses[400],
    403: errorResponses[403],
    409: { ...errorResponses[409], description: 'MB-01 already a member; MB-02 already invited' },
    422: {
      ...errorResponses[400],
      description: 'MB-03 member limit; MB-04 too many pending; BL-09 over limit',
    },
  },
});

for (const [action, summary, extra] of [
  ['resend', 'Resend the invitation email with a new link (P-11)', 'MB-05'],
  ['copy-link', 'Issue a new link without emailing it (P-11)', 'MB-21, with `link`'],
  ['revoke', 'Revoke the invitation (P-11)', 'MB-13'],
] as const) {
  registry.registerPath({
    method: 'post',
    path: `/w/{slug}/invitations/{invitationId}/${action}`,
    tags: ['Invitations'],
    summary,
    security,
    request: { params: invitationParams },
    responses: {
      200: { description: extra, ...json(Message.extend({ link: z.string().optional() })) },
      403: errorResponses[403],
      404: errorResponses[404],
      409: { ...errorResponses[409], description: 'MB-08 not pending any more' },
      429: { ...errorResponses[429], description: 'MB-12 resend limit' },
    },
  });
}

registry.registerPath({
  method: 'get',
  path: '/invitations/preview',
  tags: ['Invitations'],
  summary: 'What an Accept link is for, before signing in (P-10 step 2)',
  request: { query: z.object({ token: z.string() }) },
  responses: {
    200: {
      description: 'Invitation',
      ...json(
        z.object({
          workspaceName: z.string(),
          role: z.enum(['member', 'admin']),
          inviterName: z.string(),
          email: z.string(),
          status: z.enum(['pending', 'expired']),
        }),
      ),
    },
    404: { ...errorResponses[404], description: 'MB-08' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/invitations/accept',
  tags: ['Invitations'],
  summary: 'Accept an invitation from its link (P-10)',
  security,
  request: { body: json(AcceptInvitationBody) },
  responses: { 200: { description: 'Joined', ...json(AcceptResultSchema) }, ...acceptErrors },
});

registry.registerPath({
  method: 'get',
  path: '/me/invitations',
  tags: ['Me'],
  summary: 'Pending invitations for my email (AU-15 after sign-in)',
  security,
  responses: { 200: { description: 'Invitations' } },
});

registry.registerPath({
  method: 'post',
  path: '/me/invitations/{invitationId}/accept',
  tags: ['Me'],
  summary: 'Accept one of my pending invitations (P-10)',
  security,
  request: { params: z.object({ invitationId: z.string() }) },
  responses: { 200: { description: 'Joined', ...json(AcceptResultSchema) }, ...acceptErrors },
});

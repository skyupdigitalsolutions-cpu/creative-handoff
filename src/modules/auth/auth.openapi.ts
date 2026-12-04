// File: src/modules/auth/auth.openapi.ts

import { errorResponses, registry, z } from '../../openapi/registry.js';
import { RequestCodeBody, VerifyCodeBody } from '../../shared/schemas/auth.js';

export const MeSchema = registry.register(
  'Me',
  z.object({
    id: z.string().openapi({ example: 'usr_Qm9vZ2llV29vZ2llV29v' }),
    email: z.string().openapi({ example: 'asha@brand.in' }),
    name: z.string().nullable().openapi({ example: 'Asha K. D’Souza' }),
    mobile: z.string().nullable().openapi({ example: '+919845012345' }),
    profileComplete: z
      .boolean()
      .openapi({ description: 'False until the name/terms step is done (P-01 step 8).' }),
    isPlatformAdmin: z.boolean(),
    lastWorkspaceId: z.string().nullable(),
    rev: z.number().int(),
    createdAt: z.string().openapi({ format: 'date-time' }),
  }),
);

const CodeSentSchema = registry.register(
  'CodeSent',
  z.object({
    email: z.string(),
    digits: z.number().int().openapi({ example: 6 }),
    expiresInMinutes: z.number().int().openapi({ example: 10 }),
    resendAfterSec: z.number().int().openapi({ example: 60 }),
    messageId: z.literal('AU-01'),
    message: z.string(),
    params: z.record(z.string(), z.union([z.string(), z.number()])),
  }),
);

const TokensSchema = z.object({
  accessToken: z.string().openapi({ description: 'Keep in memory only, never in localStorage (P-03).' }),
  accessTokenExpiresIn: z.number().int().openapi({ description: 'Seconds (CFG-08).', example: 900 }),
});

const cookieNote = 'Sets the refresh-token cookie `chh_rt` (HttpOnly, SameSite=Lax, path /api/v1/auth).';

registry.registerPath({
  method: 'post',
  path: '/auth/code',
  tags: ['Auth'],
  summary: 'Email a sign-in code (P-01). Same response for known and unknown emails.',
  request: { body: { content: { 'application/json': { schema: RequestCodeBody } } } },
  responses: {
    202: { description: 'Code sent (AU-01)', content: { 'application/json': { schema: CodeSentSchema } } },
    400: errorResponses[400],
    429: { ...errorResponses[429], description: 'AU-05 resend wait, AU-06 too many requests, AU-04 locked' },
    503: { ...errorResponses[400], description: 'AU-07 email could not be sent' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/auth/verify',
  tags: ['Auth'],
  summary: 'Check the code and sign in; creates the account for a new email (P-01).',
  description: cookieNote,
  request: { body: { content: { 'application/json': { schema: VerifyCodeBody } } } },
  responses: {
    200: {
      description: 'Signed in. If user.profileComplete is false, call POST /me/complete-profile next.',
      content: {
        'application/json': { schema: TokensSchema.extend({ user: MeSchema, isNewUser: z.boolean() }) },
      },
    },
    400: errorResponses[400],
    403: { ...errorResponses[403], description: 'AU-08 account disabled' },
    422: { ...errorResponses[400], description: 'AU-02 wrong code, AU-03 expired or used' },
    429: { ...errorResponses[429], description: 'AU-04 too many wrong codes' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/auth/refresh',
  tags: ['Auth'],
  summary: 'New access token from the refresh cookie; rotates the refresh token (P-03).',
  description: cookieNote,
  responses: {
    200: { description: 'New access token', content: { 'application/json': { schema: TokensSchema } } },
    401: {
      ...errorResponses[401],
      description: 'GEN-08 session ended; AU-14 signed out from another device',
    },
    403: { ...errorResponses[403], description: 'AU-08 account disabled' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/auth/sign-out',
  tags: ['Auth'],
  summary: 'Sign out this browser (P-03 step 6). Clears the refresh cookie.',
  responses: {
    200: {
      description: 'Signed out (AU-13)',
      content: {
        'application/json': { schema: z.object({ messageId: z.literal('AU-13'), message: z.string() }) },
      },
    },
  },
});

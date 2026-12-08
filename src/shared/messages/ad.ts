// File: src/shared/messages/ad.ts

/** AD: asset details (BPD §25.10). Text must match the BPD exactly. */
export const AD_MESSAGES = {
  'AD-01':
    'This version is approved. Changing {fields} will send it back for client review, and the client will need to approve it again.',
  'AD-03': 'Each custom field name can be used only once per asset.',
  'AD-05': 'The final tracking URL was updated to use the new landing URL.',
} as const;
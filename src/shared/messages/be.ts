// File: src/shared/messages/be.ts

/** BE: bulk edit (BPD §25.11). Text must match the BPD exactly. */
export const BE_MESSAGES = {
  'BE-01': 'You selected {n} assets. Bulk edit works on up to {max} at a time.',
  'BE-02': '{n} cells have problems. Fix the cells marked in red, then save. Nothing has been saved yet.',
  'BE-03': '{n} assets updated.',
  'BE-04':
    "{saved} assets updated. {n} assets were changed by someone else while you were editing and were not saved. They're highlighted; select Load latest for these rows to review them.",
  'BE-05':
    '{n} of these assets are approved. Changing their headline, text, description, CTA or landing URL will send them back for client review.',
  'BE-06': '{n} cells have warnings (shown in yellow). Save anyway?',
  'BE-07':
    'You pasted {pasted} rows but the grid has {rows} rows below the selected cell. The extra rows were ignored.',
  'BE-08': 'Some pasted values went into read-only columns and were ignored.',
  'BE-09': 'You have unsaved bulk edits from {time}. Restore them?',
} as const;
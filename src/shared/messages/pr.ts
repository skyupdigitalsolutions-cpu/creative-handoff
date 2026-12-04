// File: src/shared/messages/pr.ts

/** PR: projects, folders and tags (BPD §25.6). Text must match the BPD exactly. */
export const PR_MESSAGES = {
  'PR-01': 'Project “{name}” created.',
  'PR-02': "This project is archived, so it's read-only. Unarchive it to make changes.",
  'PR-03': 'Archive {name}? It becomes read-only and its {n} review links pause until you unarchive it.',
  'PR-04': '{name} archived.',
  'PR-05': "{name} is active again. Review links that haven't expired work again.",
  'PR-06':
    "Move {name} to Trash? Its {assets} assets and {links} review links stop working. You can restore it for {days} days; after that it's deleted permanently.",
  'PR-07': '{name} moved to Trash. It will be permanently deleted on {date}.',
  'PR-08': '{name} restored.',
  'PR-09': 'A project named “{name}” already exists, so we restored this one as “{name} (restored)”.',
  'PR-10': 'Folders can be at most {max} levels deep.',
  'PR-11': "This folder isn't empty. Move or delete its {n} items first.",
  'PR-13': 'Delete the tag “{tag}”? It will be removed from {n} assets.',
  'PR-14': 'Type the project name exactly as shown to confirm.',
} as const;

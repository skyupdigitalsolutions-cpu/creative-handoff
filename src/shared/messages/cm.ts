// File: src/shared/messages/cm.ts

/** CM: comments (BPD §25.15). Text must match the BPD exactly. */
export const CM_MESSAGES = {
  'CM-01': 'Write a comment before posting.',
  'CM-06': 'Choose a time within the video (0:00 to {duration}).',
  'CM-08':
    "Comments can be edited or deleted only within {minutes} minutes of posting, and only while they're Open.",
  'CM-09': 'This comment was deleted.',
  'CM-10': 'Comment marked {status}.',
  'CM-11': 'This comment was already marked {status} by {name}.',
  'CM-12': 'Show resolved ({n})',
  'CM-13': '{n} open comments from earlier versions',
  'CM-14': "You can't reply to a deleted comment.",
} as const;
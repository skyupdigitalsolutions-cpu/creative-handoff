// File: src/shared/messages/al.ts

/** AL: asset library (BPD §25.9). Text must match the BPD exactly. */
export const AL_MESSAGES = {
  'AL-01': 'No assets yet. Drag files here or select Upload to add your first creative.',
  'AL-02': 'No assets match your search or filters. Try different words or select Clear filters.',
  'AL-03': "This file can't be downloaded until its security check passes.",
  'AL-05': '{name} moved to Trash. It will be permanently deleted on {date}.',
  'AL-06':
    'Move {name} and all its {n} versions to Trash? Review links will stop showing it. You can restore it for {days} days.',
  'AL-07': 'This asset has client decisions, so only an Owner or Admin can delete it.',
  'AL-08': '{name} restored.',
  'AL-09': 'Restore the project {project} first. This asset belongs to it.',
  'AL-10': '{n} assets moved to {folder}.',
} as const;
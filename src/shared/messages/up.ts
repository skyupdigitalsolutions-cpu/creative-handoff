// File: src/shared/messages/up.ts

/** UP: uploads (BPD §25.7). Text must match the BPD exactly. */
export const UP_MESSAGES = {
  'UP-01':
    'Drag files here or select Upload. Up to {maxFiles} files at a time, {maxSize} each. Allowed: {types}.',
  'UP-02': 'You can upload up to {max} files at a time. {n} files were not added.',
  'UP-03':
    "There isn't enough storage for these files. They need {needed} and {free} is left on your {plan} plan. Remove files or upgrade.",
  'UP-04': 'Connection problem — retrying…',
  'UP-05': "Upload paused — you're offline. It will continue when you reconnect.",
  'UP-06': "{fileName} couldn't finish uploading. Select Retry to continue from where it stopped.",
  'UP-07':
    'Files are still uploading. If you leave, the uploads pause. You can resume them within {hours} hours by selecting the same files again.',
  'UP-08': "{n} uploads didn't finish. Select the same files again to resume them, or discard them.",
  'UP-09':
    "This isn't the same file ({fileName}, {size}). Select the original file to resume, or start a new upload.",
  'UP-10': 'The upload of {fileName} expired after {hours} hours. Please upload it again.',
  'UP-11': "{n} files uploaded. We're checking them now.",
  'UP-12': "This project was archived or deleted while you were uploading, so {fileName} wasn't saved.",
  'UP-13': 'Cancel the upload of {fileName}? The part already sent will be discarded.',
  'UP-14':
    'Your workspace has used {percent}% of its {limit} storage. Upgrade or remove files to keep uploading.',
  'UP-16': "{fileName} didn't arrive complete. Select Retry to upload it again.",
} as const;

// File: src/shared/messages/pc.ts

/** PC: file processing (BPD §25.8). Text must match the BPD exactly. */
export const PC_MESSAGES = {
  'PC-01':
    "{fileName} failed the security check and has been blocked. It can't be viewed or downloaded. Delete it and upload a clean copy.",
  'PC-02': "We couldn't finish the security check for {fileName}. Select Retry check.",
  'PC-03': 'Preview not available for this file. You can still download it, share it and export it.',
  'PC-04': 'Preparing preview…',
  'PC-05': '{fileName} is ready.',
  'PC-06': 'Check restarted for {fileName}.',
  'PC-07': 'This file is already being checked. Please wait.',
} as const;
// File: src/shared/messages/tr.ts

/** TR: Public Quick Transfer (BPD §16, P-48 and P-49). Text must match the BPD exactly. */
export const TR_MESSAGES = {
  'TR-01': 'Send up to {files} files, {size} in total. No account needed. Links expire after {days} days.',
  'TR-02': 'These files total {size}. A public transfer can be at most {max}.',
  'TR-03': 'You can send up to {max} files in one transfer.',
  'TR-04': "You've reached today's limit of {max} transfers. Please try again tomorrow.",
  'TR-05': "Please complete the check to show you're not a robot.",
  'TR-06': 'Your link is ready. Files can be downloaded as soon as our security check finishes.',
  'TR-07': "Save this private link to delete your transfer early. We won't show it again.",
  'TR-08': 'Files are being checked for safety. This page updates automatically.',
  'TR-09': '{n} file(s) failed our security check and were removed: {names}.',
  'TR-10': 'This transfer expired on {date}. Please ask the sender to send the files again.',
  'TR-11': "This transfer isn't available. It may have been deleted.",
  'TR-12': 'This transfer has reached its download limit.',
  'TR-13': 'Transfer deleted.',
  'TR-14': "None of the files passed our security check, so this transfer can't be downloaded.",
  'TR-15': 'I agree to the Terms and confirm I have the right to share these files.',
  'TR-16': 'Please tick the box to continue.',
} as const;
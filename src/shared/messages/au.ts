// File: src/shared/messages/au.ts

/**
 * AU: sign-in and account messages (BPD §25.3). Text must match the BPD exactly.
 * AU-10 to AU-12 (Google sign-in) are omitted: Google sign-in is out of scope.
 */
export const AU_MESSAGES = {
  'AU-01':
    "We've sent a {n}-digit code to {email}. It expires in {minutes} minutes. If you can't find it, check your spam folder.",
  'AU-02': 'That code is incorrect. You have {left} attempts left.',
  'AU-03': 'This code has expired or was already used. Select Resend code to get a new one.',
  'AU-04': 'Too many incorrect codes. Please wait {wait} and request a new code.',
  'AU-05': 'Resend code in {seconds}s',
  'AU-06': 'Too many codes requested. Please wait {wait} and try again.',
  'AU-07': "We couldn't send the code to {email} just now. Please try again in a minute.",
  'AU-08': 'This account has been disabled. Contact {supportEmail} for help.',
  'AU-09': 'Please accept the Terms of Service and Privacy Policy to continue.',
  'AU-13': "You've been signed out.",
  'AU-14': 'You were signed out from another device.',
  'AU-15': 'You have {n} pending invitation(s). Accept one to join that workspace.',
  'AU-16':
    'You own {count} workspace(s). Transfer ownership (P-14) or delete them before deleting your account.',
  'AU-17': 'Type DELETE in capital letters to confirm.',
  'AU-18': 'Your account has been deleted.',
  'AU-19': "You're not part of any workspace yet. Create one, or ask your team to send you an invitation.",
  'AU-20': "You no longer have access to {workspace}. We've opened {other} instead.",
} as const;

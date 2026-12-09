// File: src/shared/messages/dc.ts

/** DC: decisions and reviewer email checks (BPD §25.16). Text must match the BPD exactly. */
export const DC_MESSAGES = {
  'DC-01':
    "To approve or request changes, please confirm your email. We'll send a {n}-digit code to {email}.",
  'DC-02': 'Code sent to {email}. It expires in {minutes} minutes.',
  'DC-03': 'Approve V{n} of {asset}? Your name, email and the time will be recorded.',
  'DC-04': 'You approved V{n} of {asset}. Thank you!',
  'DC-05': 'You already approved V{n} on {date}.',
  'DC-06':
    'A newer version (V{n}) was uploaded while you were reviewing. Please review V{n} before deciding.',
  'DC-07': 'Tell the team what to change. Pin comments on the creative help them find each point.',
  'DC-08': 'Please describe the changes you need (at least {min} characters).',
  'DC-09': 'Your change request for V{n} of {asset} has been sent to the team.',
  'DC-10': "This asset can't be approved yet because it's still being prepared.",
  'DC-12': 'Decision recorded on behalf of {client}.',
  'DC-13': 'Add a note explaining how the client gave this decision (at least 10 characters).',
  'DC-14': 'Evidence must be a PNG, JPG or PDF file of at most {max}.',
} as const;
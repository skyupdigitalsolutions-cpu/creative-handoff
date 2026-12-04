// File: src/shared/messages/ws.ts

/** WS: workspace messages (BPD §25.4). Text must match the BPD exactly. */
export const WS_MESSAGES = {
  'WS-01':
    'You already own {max} workspaces, the most allowed. Delete one, or contact {supportEmail} to raise the limit.',
  'WS-03': 'Workspace “{name}” is ready.',
  'WS-04':
    "We couldn't upload the logo. Your other changes are saved. Please upload the logo again in Settings.",
  'WS-05': 'Your logo and colour show on review pages on the Pro and Agency plans.',
  'WS-06': 'Type the workspace name exactly as shown to confirm.',
  'WS-07': '{name} will be permanently deleted on {date}. You can restore it until then.',
  'WS-08': '{name} has been restored. It is now on the Free plan.',
  'WS-09': 'Choose an Admin. If the person is a Member, make them an Admin first.',
  'WS-10': "{name} is now the Owner of {workspace}. You're now an Admin.",
  'WS-12': 'Your {plan} subscription will be cancelled now. Unused time is not refunded.',
  'WS-13': "{name} already owns the maximum number of workspaces, so they can't take ownership.",
} as const;

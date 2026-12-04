// File: src/shared/messages/mb.ts

/**
 * MB: members and invitations (BPD §25.5). Text must match the BPD exactly.
 * MB-20 and MB-21 are defined in P-10 and P-11.
 */
export const MB_MESSAGES = {
  'MB-01': '{email} is already a member of this workspace.',
  'MB-02': '{email} already has a pending invitation. Select Resend to send it again.',
  'MB-03':
    'Your {plan} plan allows {max} members, including pending invitations. Upgrade, or remove someone, to invite more.',
  'MB-04': 'You have {max} pending invitations. Revoke some before sending more.',
  'MB-05': 'Invitation sent to {email}.',
  'MB-06':
    "The invitation was created, but the email couldn't be sent. Select Resend to try again, or Copy link to share it yourself.",
  'MB-07': 'This invitation has expired. Ask {inviter} to send a new one.',
  'MB-08': 'This invitation is no longer valid. Ask the workspace Owner or Admin for a new one.',
  'MB-09':
    "This invitation was sent to {inviteEmail}, but you're signed in as {currentEmail}. Sign out and sign in with {inviteEmail} to accept it.",
  'MB-10': "Welcome to {workspace}! You've joined as {role}.",
  'MB-11': "You're already a member of {workspace}.",
  'MB-12': 'This invitation was resent {max} times in the last 24 hours. Please try again later.',
  'MB-13': 'Invitation to {email} revoked.',
  'MB-14':
    'Remove {name} from {workspace}? They lose access immediately. Their uploads, comments and review links stay. Their open tasks move to {owner}.',
  'MB-15': '{name} has been removed.',
  'MB-16': '{name} is now {role}.',
  'MB-17': "The Owner's role can only change through Transfer ownership.",
  'MB-18': "Leave {workspace}? You'll lose access immediately. Your open tasks move to the Owner.",
  'MB-19': "As the Owner, you can't leave. Transfer ownership first.",
  'MB-20': '{workspace} has reached its member limit. Ask {inviter} to upgrade the plan or free up a seat.',
  'MB-21': 'Invitation link copied.',
} as const;

// File: src/shared/messages/rv.ts

/** RV: review page, guest side (BPD §25.14). Text must match the BPD exactly. */
export const RV_MESSAGES = {
  'RV-01': 'This review is password protected. Enter the password you received.',
  'RV-02': 'This review link expired on {date}. Please ask {workspace} for a new link.',
  'RV-03': "This review link isn't available. Please ask the person who sent it for a new link.",
  'RV-04': 'That password is incorrect.',
  'RV-05': 'Too many incorrect attempts. Please wait {wait} and try again.',
  'RV-06':
    'Before you start, please tell us who you are. Your name and email are shown with your comments and decisions.',
  'RV-07': 'Not {name}? Switch reviewer',
  'RV-08': 'This asset is no longer part of this review.',
  'RV-09': "We couldn't load the preview. Select Try again, or download the file if downloads are allowed.",
  'RV-10': 'A newer version (V{n}) has been uploaded. Select View latest to see it.',
  'RV-12': 'The download limit for this link has been reached. You can still view and comment.',
  'RV-13':
    "You're viewing V{n}, an older version. Comments here stay on V{n}. Decisions can only be made on the latest version.",
  'RV-14': "There's nothing to review yet. Please check back soon.",
  'RV-15':
    "This email belongs to a member of {workspace}. Team members can comment here, but they can't approve or request changes for the client.",
} as const;
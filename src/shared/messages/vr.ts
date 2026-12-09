// File: src/shared/messages/vr.ts

/** VR: versions (BPD §25.17). Text must match the BPD exactly. */
export const VR_MESSAGES = {
  'VR-01': 'This asset already has {max} versions, the most allowed. Create a new asset instead.',
  'VR-02':
    'The new file is a {newKind}, but the current version is a {oldKind}. Upload it as a new version anyway?',
  'VR-03': 'Email reviewers who commented on or decided on this asset that a new version is ready',
  'VR-04': 'V{n} of {asset} uploaded. It becomes the current version once it passes the security check.',
  'VR-05': 'V{n} of {asset} is now the current version.',
  'VR-07': "V{n} of {asset} couldn't be used ({reason}). V{m} is still the current version.",
} as const;
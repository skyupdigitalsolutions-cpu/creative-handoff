// File: src/shared/messages/ut.ts

/** UT: UTM rules and builder (BPD §25.12). Text must match the BPD exactly. */
export const UT_MESSAGES = {
  'UT-01':
    'Unknown placeholder {token}. Use one of: {project}, {client}, {asset_name}, {platform}, {format}, {language}, {yyyymm}.',
  'UT-03': '“{value}” is already in the list.',
  'UT-05': 'Add a valid landing URL in the Details tab before building the UTM link.',
  'UT-06': "“{value}” isn't in your workspace's {param} list. Check the spelling, or ask an Admin to add it.",
  'UT-07': "“{value}” isn't an allowed {param}. Choose a value from the list.",
  'UT-08': "{param} is required by your workspace's UTM rules.",
  'UT-09': 'The landing URL already contains UTM values ({existing}). Replace them with the values below?',
  'UT-10': 'Another asset ({assetName} in {project}) already uses this exact UTM combination. Save anyway?',
  'UT-11': 'Adjusted to match your workspace rules: {before} → {after}',
  'UT-12':
    'The final URL would be {n} characters. Shorten the landing URL or UTM values to stay within 2,048 characters.',
  'UT-13': 'Final URL copied.',
} as const;
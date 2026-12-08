// File: src/shared/messages/rl.ts

/** RL: review links, team side (BPD §25.13). Text must match the BPD exactly. */
export const RL_MESSAGES = {
  'RL-01': 'Select at least one asset to share.',
  'RL-02':
    "{n} selected assets are still being checked or failed the security check, so they weren't added: {names}.",
  'RL-03': 'A review link can include up to {max} assets. You selected {n}.',
  'RL-04': 'Your {plan} plan allows {max} active review links. Revoke an old link or upgrade to create more.',
  'RL-05': 'Review link created. Copy it and send it to your client.',
  'RL-06': 'Link copied.',
  'RL-08':
    "Revoke this link? Anyone using it loses access straight away. This can't be undone, but you can create a new link later.",
  'RL-09': 'Link revoked.',
  'RL-10': "The download limit can't be lower than the {count} downloads already made.",
  'RL-13':
    'Everyone with this link will see all current and future assets in {project}, once they pass the security check.',
} as const;
// File: src/shared/messages/index.ts

import { AD_MESSAGES } from './ad.js';
import { AL_MESSAGES } from './al.js';
import { AU_MESSAGES } from './au.js';
import { BE_MESSAGES } from './be.js';
import { BL_MESSAGES } from './bl.js';
import { CM_MESSAGES } from './cm.js';
import { DC_MESSAGES } from './dc.js';
import { FD_MESSAGES } from './fd.js';
import { GEN_MESSAGES } from './gen.js';
import { HI_MESSAGES } from './hi.js';
import { MB_MESSAGES } from './mb.js';
import { PC_MESSAGES } from './pc.js';
import { RL_MESSAGES } from './rl.js';
import { RV_MESSAGES } from './rv.js';
import { TR_MESSAGES } from './tr.js';
import { UT_MESSAGES } from './ut.js';
import { PR_MESSAGES } from './pr.js';
import { UP_MESSAGES } from './up.js';
import { VR_MESSAGES } from './vr.js';
import { WS_MESSAGES } from './ws.js';

/**
 * Message catalogue (BPD §25). User-facing text is only ever produced from a message ID
 * (BPD §1.4 rule 2). Each module adds its own prefix file (AU, WS, MB, PR, UP…) here as it lands.
 */
export const MESSAGES = {
  ...GEN_MESSAGES,
  ...FD_MESSAGES,
  ...AU_MESSAGES,
  ...WS_MESSAGES,
  ...MB_MESSAGES,
  ...PR_MESSAGES,
  ...UP_MESSAGES,
  ...PC_MESSAGES,
  ...AL_MESSAGES,
  ...TR_MESSAGES,
  ...RL_MESSAGES,
  ...RV_MESSAGES,
  ...AD_MESSAGES,
  ...BE_MESSAGES,
  ...UT_MESSAGES,
  ...BL_MESSAGES,
  ...VR_MESSAGES,
  ...HI_MESSAGES,
  ...CM_MESSAGES,
  ...DC_MESSAGES,
} as const;

export type MessageId = keyof typeof MESSAGES;
export type MessageParams = Record<string, string | number>;

export function isMessageId(value: string): value is MessageId {
  return Object.hasOwn(MESSAGES, value);
}

/** Fill {placeholders} in a message. Unknown placeholders are left as-is so gaps are visible. */
export function formatMessage(id: MessageId, params: MessageParams = {}): string {
  return MESSAGES[id].replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.hasOwn(params, key) ? String(params[key]) : match,
  );
}
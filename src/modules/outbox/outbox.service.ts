// File: src/modules/outbox/outbox.service.ts

import type { ClientSession } from 'mongoose';

import type { OutboxEventPayloads, OutboxEventType } from './outbox.events.js';
import { OutboxEvent } from './outbox.model.js';

interface EnqueueOptions {
  /** Pass the transaction session so the event commits with the change. */
  session?: ClientSession;
  workspaceId?: string | null;
  /** Deliver no earlier than this time (e.g. grouped comment emails, CFG-66). */
  availableAt?: Date;
}

/**
 * Adds an event to the outbox. Call it inside `withTransaction()` next to the business change:
 *
 *   await enqueueOutbox('email.send', { to, subject, text, tag: 'invitation' }, { session, workspaceId });
 */
export async function enqueueOutbox<T extends OutboxEventType>(
  type: T,
  payload: OutboxEventPayloads[T],
  options: EnqueueOptions = {},
): Promise<string> {
  const [event] = await OutboxEvent.create(
    [
      {
        type,
        payload,
        workspaceId: options.workspaceId ?? null,
        availableAt: options.availableAt ?? new Date(),
      },
    ],
    options.session ? { session: options.session } : {},
  );
  if (!event) throw new Error('Outbox event was not created');
  return event._id;
}

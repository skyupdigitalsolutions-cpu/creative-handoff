// File: src/queues/connection.ts

import type { ConnectionOptions } from 'bullmq';

import { env } from '../config/env.js';

/**
 * BullMQ connection settings. BullMQ opens its own Redis connections (blocking commands
 * must not share the API's client), and requires maxRetriesPerRequest: null.
 * Prefix keeps queue keys apart from cache and rate-limit keys in the same Redis.
 */
export const bullConnection: ConnectionOptions = {
  url: env.REDIS_URL,
  maxRetriesPerRequest: null,
};

export const BULL_PREFIX = 'chh';

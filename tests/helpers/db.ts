// File: tests/helpers/db.ts

import mongoose from 'mongoose';

import { connectDatabase, disconnectDatabase } from '../../src/database/connection.js';
import { connectRedis, disconnectRedis, getRedis } from '../../src/lib/redis.js';

/**
 * Connects tests to MongoDB (database ending in "_test") and Redis (DB 15).
 * Needs the Docker services running: `docker compose up -d`.
 * Refuses to run against any database that doesn't end in "_test", so a misconfigured
 * MONGODB_URI can never wipe development data.
 */
export async function connectTestServices(): Promise<void> {
  const dbName = new URL(process.env.MONGODB_URI ?? '').pathname.replace('/', '');
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to run tests against database "${dbName}". Use a name ending in "_test".`);
  }
  if (mongoose.connection.readyState !== mongoose.ConnectionStates.connected) await connectDatabase();
  await connectRedis();
  // Build indexes up front so unique and partial indexes behave as in production.
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
}

export async function resetTestData(): Promise<void> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('Test database not connected');
  const collections = await db.collections();
  await Promise.all(collections.map((c) => c.deleteMany({})));
  await getRedis().flushdb();
}

export async function disconnectTestServices(): Promise<void> {
  await disconnectRedis();
  await disconnectDatabase();
}

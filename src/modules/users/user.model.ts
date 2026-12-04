// File: src/modules/users/user.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { revisionPlugin } from '../../database/plugins/revision.plugin.js';
import { baseSchemaOptions, idField } from '../../database/schema.js';
import { USER_STATES } from '../../shared/enums/index.js';

/**
 * User (BPD §4.1, §4.3). Created the first time an email verifies a code (P-01).
 * Not tenant-scoped: a user can belong to several workspaces.
 *
 * `name` and `termsAcceptedAt` stay empty until the name/terms step; until both are saved
 * the user can't use the app (profileComplete = false).
 * Deleted users keep their ID (audit history) but lose name and email (P-06).
 */
const UserSchema = new Schema(
  {
    _id: idField('usr'),
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, default: null, trim: true },
    /** Stored as +91XXXXXXXXXX (FF-02). */
    mobile: { type: String, default: null },
    state: { type: String, enum: USER_STATES, default: 'active', required: true },
    lastWorkspaceId: { type: String, default: null },
    isPlatformAdmin: { type: Boolean, default: false },
    termsAcceptedAt: { type: Date, default: null },
    disabledAt: { type: Date, default: null },
    deletedAt: { type: Date, default: null },
    // Declared for typing; the revision plugin manages it (G-10).
    rev: { type: Number, default: 0, min: 0 },
  },
  { ...baseSchemaOptions, collection: 'users' },
);

UserSchema.plugin(revisionPlugin);

export type UserDoc = InferSchemaType<typeof UserSchema> & { _id: string };

export const User = model('User', UserSchema);

export const DELETED_USER_NAME = 'Deleted user';

export function isProfileComplete(user: { name?: string | null; termsAcceptedAt?: Date | null }): boolean {
  return Boolean(user.name) && Boolean(user.termsAcceptedAt);
}

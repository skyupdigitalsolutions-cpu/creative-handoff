// File: src/modules/auth/otp-challenge.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

import { baseSchemaOptions, idField } from '../../database/schema.js';
import { OTP_PURPOSES } from '../../shared/enums/index.js';

/**
 * Email code challenge (P-01, P-35). Only the HMAC of the code is stored (BR-01.2).
 * Only the newest unused code per email and purpose works (BR-01.3): requesting a new
 * code cancels the older ones.
 */
const OtpChallengeSchema = new Schema(
  {
    _id: idField('otp'),
    email: { type: String, required: true, lowercase: true, trim: true },
    purpose: { type: String, enum: OTP_PURPOSES, required: true },
    codeHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    wrongAttempts: { type: Number, default: 0 },
    usedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    /** Review link the code belongs to (reviewer_verify only, Week 3). */
    shareLinkId: { type: String, default: null },
    requestIp: { type: String, default: null },
  },
  { ...baseSchemaOptions, collection: 'otpChallenges' },
);

OtpChallengeSchema.index({ email: 1, purpose: 1, createdAt: -1 });
// Challenges are removed one day after they expire.
OtpChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 24 * 3600 });

export type OtpChallengeDoc = InferSchemaType<typeof OtpChallengeSchema> & { _id: string };

export const OtpChallenge = model('OtpChallenge', OtpChallengeSchema);

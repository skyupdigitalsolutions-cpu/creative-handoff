// File: src/config/platform-setting.model.ts

import { model, Schema, type InferSchemaType } from 'mongoose';

/**
 * Runtime overrides for platform-scope CFG values (P-60). The document ID is the CFG key,
 * e.g. { _id: 'CFG-02', value: 900 }. Only platform admins write here (Week 4).
 * Not tenant-scoped: these settings apply to the whole platform.
 */
const PlatformSettingSchema = new Schema(
  {
    _id: { type: String, required: true },
    value: { type: Schema.Types.Mixed, required: true },
    updatedBy: { type: String, default: null },
    reason: { type: String, default: null },
  },
  { timestamps: true, versionKey: false, collection: 'platformSettings', minimize: false },
);

export type PlatformSettingDoc = InferSchemaType<typeof PlatformSettingSchema>;

export const PlatformSetting = model('PlatformSetting', PlatformSettingSchema);

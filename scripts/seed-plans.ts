// File: scripts/seed-plans.ts

import { CFG_DEFAULTS } from '../src/config/cfg.defaults.js';
import { PlatformSetting } from '../src/config/platform-setting.model.js';
import { connectDatabase, disconnectDatabase } from '../src/database/connection.js';

/**
 * Seeds the plans (CFG-60: Free, Pro, Agency) into platformSettings so a platform admin can edit
 * prices and limits later (P-59) without a code release. Safe to run more than once: an existing
 * row is left untouched unless --force is passed.
 *
 *   npm run seed:plans            create the row if missing
 *   npm run seed:plans -- --force reset it to the code defaults
 */
const force = process.argv.includes('--force');

await connectDatabase();
try {
  const existing = await PlatformSetting.findById('CFG-60').lean();
  if (existing && !force) {
    console.log('Plans already seeded (CFG-60). Use --force to reset them to the code defaults.');
  } else {
    await PlatformSetting.updateOne(
      { _id: 'CFG-60' },
      { $set: { value: CFG_DEFAULTS['CFG-60'].value, updatedBy: 'seed-plans', reason: 'Initial plans' } },
      { upsert: true },
    );
    const plans = Object.entries(CFG_DEFAULTS['CFG-60'].value)
      .map(([code, p]) => `${code}: ${p.maxMembers} members`)
      .join(', ');
    console.log(`Plans ${existing ? 'reset' : 'seeded'}: ${plans}`);
  }
} finally {
  await disconnectDatabase();
}

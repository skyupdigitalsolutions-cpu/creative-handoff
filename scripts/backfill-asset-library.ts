// File: scripts/backfill-asset-library.ts

import { connectDatabase, disconnectDatabase } from '../src/database/connection.js';
import { AssetVersion } from '../src/modules/assets/asset-version.model.js';
import { Asset } from '../src/modules/assets/asset.model.js';
import { assetNameKey } from '../src/modules/assets/asset.service.js';
import { fileKindOf } from '../src/shared/enums/index.js';

/**
 * Week 2 Day 4 added library fields to assets (nameKey, fileKind, fileNames,
 * latestProcessingState). Assets uploaded before that don't have them. This fills them in from
 * each asset's versions. Safe to run more than once:  npm run backfill:assets
 */
await connectDatabase();
try {
  const assets = await Asset.find({ nameKey: { $exists: false } })
    .setOptions({ skipTenantCheck: true })
    .lean();
  for (const asset of assets) {
    const versions = await AssetVersion.find({ workspaceId: asset.workspaceId, assetId: asset._id })
      .sort({ number: 1 })
      .lean();
    const latest = versions.at(-1);
    await Asset.updateOne(
      { workspaceId: asset.workspaceId, _id: asset._id },
      {
        $set: {
          nameKey: assetNameKey(asset.name),
          fileKind: fileKindOf(latest?.fileType ?? ''),
          fileNames: versions.map((v) => v.fileName),
          latestProcessingState: latest?.processingState ?? 'uploaded',
          reviewState: 'not_in_review',
        },
      },
      { timestamps: false },
    );
  }
  console.log(`Backfilled ${assets.length} asset(s).`);
} finally {
  await disconnectDatabase();
}
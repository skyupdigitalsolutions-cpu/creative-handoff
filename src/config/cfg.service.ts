// File: src/config/cfg.service.ts

import { logger } from '../lib/logger.js';

import { CFG_DEFAULTS, isCfgKey, type CfgKey, type CfgValue } from './cfg.defaults.js';
import { PlatformSetting } from './platform-setting.model.js';

/**
 * Reads configuration values (CFG-01 … CFG-86).
 *
 *   const otpValiditySec = cfg.get('CFG-02');
 *
 * Order: platform override from the database (platform-scope keys only) → code default.
 * Overrides are kept in memory and refreshed every CFG-85 seconds, so `get()` is synchronous
 * and never hits the database on the request path. New values apply to new actions only
 * (BR-60.1); nothing already saved is changed.
 *
 * Workspace-scope keys (CFG-39…CFG-55) get per-workspace values from Week 1 Day 5 via
 * `getForWorkspace()`; until then they return the platform default.
 */
class CfgService {
  private overrides = new Map<CfgKey, unknown>();
  private timer: NodeJS.Timeout | undefined;
  private lastLoadedAt: Date | undefined;

  get<K extends CfgKey>(key: K): CfgValue<K> {
    if (this.overrides.has(key)) return this.overrides.get(key) as CfgValue<K>;
    return CFG_DEFAULTS[key].value;
  }

  /** Workspace-scope value: the workspace's own setting if it has one, else the platform value. */
  getForWorkspace<K extends CfgKey>(
    key: K,
    workspaceSettings?: Partial<Record<string, unknown>> | null,
  ): CfgValue<K> {
    const own = workspaceSettings?.[key];
    if (
      CFG_DEFAULTS[key].scope === 'workspace' &&
      own !== undefined &&
      isSameShape(own, CFG_DEFAULTS[key].value)
    ) {
      return own as CfgValue<K>;
    }
    return this.get(key);
  }

  /** Loads platform overrides from the database. Invalid rows are ignored and logged, never applied. */
  async refresh(): Promise<void> {
    const rows = await PlatformSetting.find({}).lean();
    const next = new Map<CfgKey, unknown>();
    for (const row of rows) {
      const key = row._id;
      if (!isCfgKey(key)) {
        logger.warn({ key }, 'Ignoring unknown platform setting');
        continue;
      }
      const definition = CFG_DEFAULTS[key];
      if (definition.scope !== 'platform') {
        logger.warn({ key, scope: definition.scope }, 'Ignoring override for a non-platform setting');
        continue;
      }
      if (!isSameShape(row.value, definition.value)) {
        logger.warn({ key }, 'Ignoring platform setting with the wrong shape');
        continue;
      }
      next.set(key, row.value);
    }
    this.overrides = next;
    this.lastLoadedAt = new Date();
  }

  /** Loads overrides now and keeps them fresh. Call once at process start (API and worker). */
  async start(): Promise<void> {
    await this.refresh();
    const intervalMs = this.get('CFG-85') * 1000;
    this.timer = setInterval(() => {
      this.refresh().catch((error: unknown) => logger.error({ err: error }, 'CFG refresh failed'));
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Clears in-memory overrides (tests). */
  reset(): void {
    this.overrides.clear();
  }

  get loadedAt(): Date | undefined {
    return this.lastLoadedAt;
  }
}

/**
 * Structural check: same primitive type, or for objects the same keys with matching shapes.
 * Arrays only need to be arrays. `null` is accepted where the default is null or an object
 * property that may be null (e.g. unlimited review links).
 */
export function isSameShape(candidate: unknown, reference: unknown): boolean {
  if (reference === null) return candidate === null || typeof candidate === 'number';
  if (Array.isArray(reference)) return Array.isArray(candidate);
  if (typeof reference !== 'object') return typeof candidate === typeof reference;
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
  const ref = reference as Record<string, unknown>;
  const cand = candidate as Record<string, unknown>;
  return Object.keys(ref).every((k) => k in cand && isSameShape(cand[k], ref[k]));
}

export const cfg = new CfgService();

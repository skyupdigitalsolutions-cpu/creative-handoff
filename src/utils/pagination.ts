// File: src/utils/pagination.ts

import { cfg } from '../config/cfg.service.js';

/**
 * Cursor pagination (G-23): "Load more" with CFG-19 items per page. The cursor encodes the
 * sort value and ID of the last item, so pages stay stable while records are added.
 */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export function pageSize(requested?: number): number {
  return Math.min(requested ?? cfg.get('CFG-19'), 100);
}

export function encodeCursor(sortValue: Date | string, id: string): string {
  const value = sortValue instanceof Date ? sortValue.toISOString() : sortValue;
  return Buffer.from(JSON.stringify([value, id])).toString('base64url');
}

export function decodeCursor(cursor: string | undefined): { value: string; id: string } | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return { value: parsed[0], id: parsed[1] };
    }
  } catch {
    // Invalid cursors simply start from the beginning.
  }
  return null;
}

/** Escapes user text for a case-insensitive "contains" search (AC-24.3: % or " are plain text). */
export function containsRegex(text: string): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

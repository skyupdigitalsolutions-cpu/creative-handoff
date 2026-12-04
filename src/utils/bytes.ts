// File: src/utils/bytes.ts

/**
 * File sizes for messages (G-21): 1 KB = 1,024 bytes, one decimal from MB up, e.g. "2.4 GB".
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes.toLocaleString('en-IN')} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded.toLocaleString('en-IN')} ${units[unit]}`;
}

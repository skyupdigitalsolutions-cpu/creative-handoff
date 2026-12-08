// File: src/shared/utm/index.ts

/**
 * UTM rules (BPD §10, validation rules UTM-01 to UTM-08), as plain functions with no server
 * dependencies, so the browser preview and the server use exactly the same code (BR-30.1).
 */

export const UTM_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const;
export type UtmParam = (typeof UTM_PARAMS)[number];
export type UtmValues = Record<UtmParam, string>;

export const EMPTY_UTM: UtmValues = {
  utm_source: '',
  utm_medium: '',
  utm_campaign: '',
  utm_content: '',
  utm_term: '',
};

export const UTM_PLACEHOLDERS = [
  'project',
  'client',
  'asset_name',
  'platform',
  'format',
  'language',
  'yyyymm',
] as const;
export type UtmPlaceholder = (typeof UTM_PLACEHOLDERS)[number];

export interface UtmFormat {
  /** CFG-39 */
  separator: '_' | '-';
  /** CFG-40 */
  lowerCase: boolean;
}

export const MAX_UTM_LENGTH = 100;
export const MAX_URL_LENGTH = 2048;

/** FF-21 characters. Upper case is allowed only when lower case isn't forced. */
const allowedChars = (format: UtmFormat) => (format.lowerCase ? /[a-z0-9._-]/ : /[A-Za-z0-9._-]/);

export type NormalizeResult =
  { ok: true; value: string; changed: boolean } | { ok: false; messageId: 'FD-31' };

/**
 * BR-30.2: trim; lower case if CFG-40; every run of spaces or characters outside FF-21
 * becomes the separator; repeated separators merge; no separator at the start or end.
 * Empty or longer than 100 characters → FD-31. "Diwali Sale 2026!" → "diwali_sale_2026".
 */
export function normalizeUtmValue(raw: string, format: UtmFormat): NormalizeResult {
  let value = raw.trim();
  if (format.lowerCase) value = value.toLowerCase();
  const allowed = allowedChars(format);
  let out = '';
  let pendingSeparator = false;
  for (const ch of value) {
    if (allowed.test(ch)) {
      if (pendingSeparator && out.length > 0) out += format.separator;
      pendingSeparator = false;
      out += ch;
    } else {
      pendingSeparator = true;
    }
  }
  // Merge repeated separators (including ones typed by the user) and trim them from the ends.
  const sep = format.separator === '_' ? '_' : '\\-';
  out = out.replace(new RegExp(`${sep}{2,}`, 'g'), format.separator);
  out = out.replace(new RegExp(`^${sep}+|${sep}+$`, 'g'), '');
  if (out.length === 0 || out.length > MAX_UTM_LENGTH) return { ok: false, messageId: 'FD-31' };
  return { ok: true, value: out, changed: out !== raw };
}

export type LandingUrlCheck = { ok: true; url: URL; insecure: boolean } | { ok: false; messageId: 'FD-09' };

/**
 * FF-06: https:// or http://, at most 2,048 characters, no spaces, host with a dot and a
 * top-level domain (or an IP address). Parsed with the WHATWG URL parser. http:// passes
 * with the FD-10 warning (`insecure`).
 */
export function checkLandingUrl(raw: string): LandingUrlCheck {
  const value = raw.trim();
  if (value.length === 0 || value.length > MAX_URL_LENGTH || /\s/.test(value))
    return { ok: false, messageId: 'FD-09' };
  if (!/^https?:\/\//i.test(value)) return { ok: false, messageId: 'FD-09' };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, messageId: 'FD-09' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, messageId: 'FD-09' };
  const host = url.hostname;
  const isIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  const isIpv6 = host.startsWith('[');
  const hasTld = /^[^.]+(\.[^.]+)*\.[a-z][a-z0-9-]{1,62}$/i.test(host) && !host.endsWith('.');
  if (!isIpv4 && !isIpv6 && !hasTld) return { ok: false, messageId: 'FD-09' };
  return { ok: true, url, insecure: url.protocol === 'http:' };
}

/** utm_* parameters already in a landing URL (UT-09). */
export function existingUtmParams(landingUrl: string): string[] {
  const check = checkLandingUrl(landingUrl);
  if (!check.ok) return [];
  return [...check.url.searchParams.keys()].filter((k) => k.toLowerCase().startsWith('utm_'));
}

export interface BuildResult {
  url: string;
  length: number;
  tooLong: boolean;
}

/**
 * BR-30.3: keep the path, other query parameters and #fragment; with `replaceExisting`,
 * drop existing utm_* first; add the non-empty values in the order source, medium,
 * campaign, content, term, each encoded by the URL library.
 */
export function buildFinalUrl(
  landingUrl: string,
  values: UtmValues,
  options: { replaceExisting: boolean },
): BuildResult | null {
  const check = checkLandingUrl(landingUrl);
  if (!check.ok) return null;
  const url = new URL(check.url.href);
  if (options.replaceExisting) {
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith('utm_')) url.searchParams.delete(key);
    }
  }
  for (const param of UTM_PARAMS) {
    const value = values[param];
    if (value) url.searchParams.set(param, value);
  }
  const href = url.href;
  return { url: href, length: href.length, tooLong: href.length > MAX_URL_LENGTH };
}

/** Placeholders used in a pattern that aren't in the list (UT-01). */
export function unknownPlaceholders(pattern: string): string[] {
  const found = [...pattern.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1] ?? '');
  return found
    .filter((name) => !(UTM_PLACEHOLDERS as readonly string[]).includes(name))
    .map((name) => `{${name}}`);
}

/** The fixed text of a pattern (placeholders removed) uses only FF-21 characters. */
export function patternTextIsValid(pattern: string, format: UtmFormat): boolean {
  const fixed = pattern.replace(/\{[^{}]*\}/g, '');
  const allowed = allowedChars(format);
  return [...fixed].every((ch) => allowed.test(ch));
}

/** Fills a template pattern, then normalises the result (empty stays empty). */
export function fillPattern(
  pattern: string,
  context: Partial<Record<UtmPlaceholder, string>>,
  format: UtmFormat,
): string {
  if (!pattern) return '';
  const filled = pattern.replace(
    /\{([a-z_]+)\}/g,
    (_m, name: string) => context[name as UtmPlaceholder] ?? '',
  );
  const result = normalizeUtmValue(filled, format);
  return result.ok ? result.value : '';
}

/** Key for the duplicate check (BR-30.4): the 5 values, empty counting as a value. */
export const utmKey = (values: UtmValues) => UTM_PARAMS.map((p) => values[p]).join('\u001f');
// File: src/config/cfg.defaults.ts

import { env } from './env.js';

/**
 * Configuration values CFG-01 … CFG-86 (BPD §3.3, §3.4). Code reads these through
 * `cfg.get('CFG-xx')`, never hard-coded numbers (BPD §1.4 rule 3).
 *
 * Units, used consistently:
 *   *Sec  = seconds · *Bytes = bytes · *Px = pixels · counts are plain numbers.
 *
 * Scope ("Changed by" in the BPD):
 *   release   – changed only by a code release
 *   platform  – a platform admin can override it at runtime (P-60), stored in platformSettings
 *   workspace – Owner/Admin can change it per workspace (stored on the workspace, from Week 1 Day 5)
 */

export type CfgScope = 'release' | 'platform' | 'workspace';

export interface CfgDefinition<T> {
  scope: CfgScope;
  label: string;
  value: T;
}

const def = <T>(scope: CfgScope, label: string, value: T): CfgDefinition<T> => ({ scope, label, value });

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface PlanLimits {
  label: string;
  monthlyPricePaise: number;
  yearlyPricePaise: number;
  /** Includes the Owner; pending invitations count as seats. */
  maxMembers: number;
  /** All versions and derivatives, including Trash. */
  maxStorageBytes: number;
  maxFileBytes: number;
  /** null = unlimited */
  maxActiveReviewLinks: number | null;
  branding: boolean;
}

export const CFG_DEFAULTS = {
  // ---------- Sign-in (P-01, P-35) ----------
  'CFG-01': def('release', 'OTP length (digits)', 6),
  'CFG-02': def('platform', 'OTP validity', 10 * MINUTE),
  'CFG-03': def('platform', 'Wrong attempts allowed per OTP', 5),
  'CFG-04': def('platform', 'Wait before Resend code', 60),
  'CFG-05': def('platform', 'Code requests per email per rolling hour', 5),
  'CFG-06': def('platform', 'Code requests per IP per rolling hour', 30),
  'CFG-07': def('platform', 'Cool-down after too many attempts or requests', 15 * MINUTE),

  // ---------- Sessions (P-03) ----------
  'CFG-08': def('release', 'Access token lifetime', 15 * MINUTE),
  'CFG-09': def('platform', 'Refresh token idle lifetime', 7 * DAY),
  'CFG-10': def('platform', 'Refresh token absolute lifetime', 30 * DAY),
  'CFG-11': def('platform', 'Active sessions per user', 10),

  // ---------- Workspaces and members ----------
  'CFG-12': def('platform', 'Workspaces one user can own', 3),
  'CFG-13': def('platform', 'Invitation validity', 7 * DAY),
  'CFG-14': def('platform', 'Resends per invitation', { max: 3, windowSec: DAY }),
  'CFG-15': def('platform', 'Pending invitations per workspace', 50),
  'CFG-16': def('platform', 'Logo maximum file size', 2 * MB),
  'CFG-17': def('platform', 'Workspace deletion grace period', 30 * DAY),
  'CFG-18': def('platform', 'Trash retention', 30 * DAY),

  // ---------- Lists, search, library ----------
  'CFG-19': def('release', 'Items per list page', 40),
  'CFG-20': def('release', 'Minimum characters before search', 2),
  'CFG-21': def('platform', 'Maximum folder depth', 3),
  'CFG-22': def('platform', 'Tags per asset', 10),
  'CFG-23': def('platform', 'Custom fields per asset', 20),

  // ---------- Uploads and processing ----------
  'CFG-24': def('platform', 'Allowed upload types (extensions)', {
    withPreview: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'mp4', 'mov', 'webm', 'pdf'],
    withoutPreview: ['psd', 'ai', 'zip'],
  }),
  // Decision: 5 GB maximum per file (overrides the BPD's 20 GB hard maximum).
  'CFG-25': def('platform', 'Hard maximum single-file size (plan limit applies first)', 5 * GB),
  'CFG-26': def('platform', 'Files per upload batch', 50),
  'CFG-27': def('release', 'Upload part size', 16 * MB),
  'CFG-28': def('release', 'Parallel uploads', { files: 3, partsPerFile: 4 }),
  'CFG-29': def('release', 'Retries per failed upload part', { count: 3, delaysSec: [2, 4, 8] }),
  'CFG-30': def('platform', 'Upload resume window', 24 * HOUR),
  'CFG-31': def('release', 'Presigned URL validity', { uploadPartSec: 60 * MINUTE, downloadSec: 5 * MINUTE }),
  'CFG-32': def('platform', 'Malware scan timeout per file', 10 * MINUTE),
  'CFG-33': def('platform', 'Retries for scan / processing jobs', { count: 3, delaysSec: [60, 300, 900] }),
  'CFG-34': def('platform', 'Maximum run time of a processing job', 60 * MINUTE),
  // Decision: no video transcoding; thumbnails + original playback.
  'CFG-35': def('release', 'Preview sizes', { thumbnailPx: 480, imagePreviewPx: 2048 }),
  'CFG-36': def('platform', 'Keep blocked files', 30 * DAY),
  'CFG-37': def('platform', 'Versions per asset', 50),
  'CFG-38': def('platform', 'Rows per bulk-edit save', 500),

  // ---------- UTM (P-29, P-30) ----------
  'CFG-39': def<'_' | '-'>('workspace', 'UTM separator', '_'),
  'CFG-40': def('workspace', 'Force UTM lower case', true),
  'CFG-41': def('workspace', 'Required UTM parameters', ['utm_source', 'utm_medium', 'utm_campaign']),
  'CFG-42': def<'off' | 'warn' | 'block'>('workspace', 'Controlled list mode', 'warn'),
  'CFG-43': def('workspace', 'Warn on duplicate UTM', true),
  'CFG-44': def('platform', 'Starting UTM lists for new workspaces', {
    sources: ['facebook', 'instagram', 'google', 'youtube', 'linkedin', 'x', 'newsletter'],
    mediums: ['paid_social', 'cpc', 'display', 'video', 'email', 'organic_social', 'referral'],
  }),

  // ---------- Review links (P-31 to P-35) ----------
  'CFG-45': def('workspace', 'Default review link expiry (days)', 14),
  'CFG-46': def('platform', 'Longest review link expiry (days)', 90),
  'CFG-47': def('workspace', 'Downloads allowed on new links by default', false),
  'CFG-48': def('platform', 'Highest download limit (empty = unlimited)', 1000),
  'CFG-49': def('platform', 'Wrong link-password attempts', { max: 5, windowSec: 15 * MINUTE }),
  'CFG-50': def('platform', 'Assets per review link', 200),
  'CFG-51': def('platform', 'Reviewer email verification lasts', 12 * HOUR),
  'CFG-52': def('workspace', 'Reviewers can see older versions', true),
  'CFG-53': def('platform', 'Window to edit or delete own comment (only while Open)', 15 * MINUTE),
  'CFG-54': def('platform', 'Minimum reason length (request changes / on-behalf note)', 5),
  'CFG-55': def('workspace', 'Auto-create a task when changes are requested', true),

  // ---------- Export (P-43, P-44) ----------
  'CFG-56': def('platform', 'Assets per export', 1000),
  'CFG-57': def('platform', 'Keep export files', 7 * DAY),
  'CFG-58': def('platform', 'Export job', { retries: 2, timeoutSec: 15 * MINUTE }),

  // ---------- Public Quick Transfer (P-48, P-49) ----------
  'CFG-59': def('platform', 'Public transfer limits', {
    maxTotalBytes: 2 * GB,
    maxFiles: 20,
    expirySec: 7 * DAY,
    maxDownloads: 100,
    transfersPerIpPerDay: 10,
  }),

  // ---------- Plans and billing (P-52 to P-56) ----------
  'CFG-60': def<Record<'free' | 'pro' | 'agency', PlanLimits>>('platform', 'Plans and limits', {
    free: {
      label: 'Free',
      monthlyPricePaise: 0,
      yearlyPricePaise: 0,
      maxMembers: 2,
      maxStorageBytes: 5 * GB,
      maxFileBytes: 1 * GB,
      maxActiveReviewLinks: 5,
      branding: false,
    },
    pro: {
      label: 'Pro',
      monthlyPricePaise: 1_499_00,
      yearlyPricePaise: 14_990_00,
      maxMembers: 10,
      maxStorageBytes: 250 * GB,
      maxFileBytes: 5 * GB,
      maxActiveReviewLinks: null,
      branding: true,
    },
    agency: {
      label: 'Agency',
      monthlyPricePaise: 4_999_00,
      yearlyPricePaise: 49_990_00,
      maxMembers: 50,
      maxStorageBytes: 1024 * GB,
      // Decision: 5 GB maximum per file on every plan (BPD listed 20 GB for Agency).
      maxFileBytes: 5 * GB,
      maxActiveReviewLinks: null,
      branding: true,
    },
  }),
  'CFG-61': def('platform', 'GST rate (percent)', 18),
  'CFG-62': def('platform', "Seller's GST state", { name: 'Karnataka', code: '29' }),
  'CFG-63': def('platform', 'Grace period after a failed renewal', 7 * DAY),
  'CFG-64': def('platform', 'Storage warning level (percent)', 90),

  // ---------- Notifications ----------
  'CFG-65': def('platform', 'Email delivery retries', { count: 3, delaysSec: [60, 300, 1800] }),
  'CFG-66': def('platform', 'Comment email grouping window', 15 * MINUTE),
  'CFG-67': def('platform', 'Keep in-app notifications', 90 * DAY),

  // ---------- API and client behaviour ----------
  'CFG-68': def('release', 'Toast display time', 5),
  'CFG-69': def('release', 'API waiting times', { hintAfterSec: 10, timeoutSec: 30 }),
  'CFG-70': def('release', 'Retries for read requests', { count: 2, delaysSec: [1, 3] }),
  'CFG-71': def('release', 'Keep idempotency keys', 24 * HOUR),
  'CFG-72': def('platform', 'API rate limits (requests per minute)', { perUser: 300, perGuestIp: 120 }),
  'CFG-73': def('release', 'Keep unsaved drafts in the browser', 24 * HOUR),
  'CFG-74': def('platform', 'Keep audit records', 2 * 365 * DAY),
  'CFG-75': def('platform', 'Support email shown in messages', env.SUPPORT_EMAIL),
  'CFG-76': def('platform', 'Payment-pending checkout window', 30 * MINUTE),
  'CFG-77': def('release', 'Clean-up job interval', 60 * MINUTE),
  'CFG-78': def('release', 'Search debounce (milliseconds)', 300),
  'CFG-79': def('release', 'Bulk-edit autosave interval', 5),
  'CFG-80': def('platform', 'Values per UTM controlled list', 100),
  'CFG-81': def('platform', 'UTM templates per workspace', 50),
  'CFG-82': def('platform', 'Evidence file for on-behalf decisions', {
    extensions: ['png', 'jpg', 'jpeg', 'pdf'],
    maxBytes: 5 * MB,
  }),
  'CFG-83': def('release', 'Live status refresh', 30),
  'CFG-84': def('platform', 'Razorpay total billing cycles', { monthly: 120, yearly: 10 }),
  'CFG-85': def('release', 'Platform settings cache', 60),
  'CFG-86': def('release', 'Video poster frame (seconds into the video)', 1),
};

export type CfgKey = keyof typeof CFG_DEFAULTS;
export type CfgValue<K extends CfgKey> = (typeof CFG_DEFAULTS)[K]['value'];

export const CFG_KEYS = Object.keys(CFG_DEFAULTS) as CfgKey[];

export function isCfgKey(value: string): value is CfgKey {
  return Object.hasOwn(CFG_DEFAULTS, value);
}

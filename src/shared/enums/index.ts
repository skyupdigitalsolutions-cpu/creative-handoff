// File: src/shared/enums/index.ts

/**
 * Enums shared with the frontend (exported through OpenAPI). Values are stored in the database
 * exactly as written here, so never rename a value: add a new one and migrate.
 */

export const ROLES = ['owner', 'admin', 'member'] as const;
export type Role = (typeof ROLES)[number];

/** BPD §4.2 workspace states. "Over limit" is a separate flag, not a state. */
export const WORKSPACE_STATES = ['active', 'suspended', 'pending_deletion'] as const;
export type WorkspaceState = (typeof WORKSPACE_STATES)[number];

export const MEMBERSHIP_STATES = ['active', 'ended'] as const;
export type MembershipState = (typeof MEMBERSHIP_STATES)[number];

export const PLAN_CODES = ['free', 'pro', 'agency'] as const;
export type PlanCode = (typeof PLAN_CODES)[number];

/** Who performed an action, for audit records (P-62). */
export const ACTOR_TYPES = ['user', 'guest', 'system', 'platform_admin'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

/** Usage limits a workspace can exceed (G-17, BL-09). */
export const LIMIT_KINDS = ['storage', 'members', 'review_links'] as const;
export type LimitKind = (typeof LIMIT_KINDS)[number];

/** BPD §4.3 user states. */
export const USER_STATES = ['active', 'disabled', 'deleted'] as const;
export type UserState = (typeof USER_STATES)[number];

/** Why a session ended (P-03, P-06, P-58). */
export const SESSION_END_REASONS = [
  'sign_out',
  'signed_out_elsewhere',
  'reuse_detected',
  'session_limit',
  'user_disabled',
  'account_deleted',
] as const;
export type SessionEndReason = (typeof SESSION_END_REASONS)[number];

/** OTP challenge purposes. Account deletion uses sign_in, as the BPD specifies (P-06 step 3). */
export const OTP_PURPOSES = ['sign_in', 'reviewer_verify'] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

/** BPD §4.4 project states; workStatus is only a label (BR-16.2). */
export const PROJECT_STATES = ['active', 'archived', 'in_trash'] as const;
export type ProjectState = (typeof PROJECT_STATES)[number];

export const WORK_STATUSES = ['planned', 'in_progress', 'on_hold', 'completed'] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

/** BPD §4.5 upload session states. */
export const UPLOAD_SESSION_STATES = [
  'started',
  'uploading',
  'completing',
  'completed',
  'aborted',
  'expired',
] as const;
export type UploadSessionState = (typeof UPLOAD_SESSION_STATES)[number];

/** BPD §4.6 version processing states. */
export const PROCESSING_STATES = [
  'uploaded',
  'scanning',
  'processing',
  'available',
  'available_no_preview',
  'blocked',
  'scan_failed',
] as const;
export type ProcessingState = (typeof PROCESSING_STATES)[number];

/** BPD §4.7 version review states ("Superseded" is a badge, not a state). */
export const REVIEW_STATES = ['not_in_review', 'in_review', 'changes_requested', 'approved'] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export const ASSET_STATES = ['active', 'in_trash'] as const;
export type AssetState = (typeof ASSET_STATES)[number];

/** Library filter "file kind" (P-24 step 4). */
export const FILE_KINDS = ['image', 'video', 'pdf', 'source'] as const;
export type FileKind = (typeof FILE_KINDS)[number];

const KIND_BY_EXTENSION: Record<string, FileKind> = {
  jpg: 'image',
  jpeg: 'image',
  png: 'image',
  webp: 'image',
  gif: 'image',
  mp4: 'video',
  mov: 'video',
  webm: 'video',
  pdf: 'pdf',
};

/** PSD, AI, ZIP and anything else allowed later count as "Source file". */
export const fileKindOf = (extension: string): FileKind =>
  KIND_BY_EXTENSION[extension.toLowerCase()] ?? 'source';

/** How a file kind is named in messages such as VR-02. */
export const FILE_KIND_LABELS: Record<FileKind, string> = {
  image: 'image',
  video: 'video',
  pdf: 'PDF',
  source: 'source file',
};

/** Public Quick Transfer (BPD §4.9, P-48 / P-49). */
export const TRANSFER_STATES = ['uploading', 'checking', 'active', 'blocked', 'expired', 'deleted'] as const;
export type TransferState = (typeof TRANSFER_STATES)[number];

/**
 * One file in a transfer: uploading → uploaded → clean (downloadable), or infected / failed
 * (removed, TR-09), or rejected (failed the size or real-type check when its upload finished).
 */
export const TRANSFER_FILE_STATES = [
  'uploading',
  'uploaded',
  'clean',
  'infected',
  'failed',
  'rejected',
] as const;
export type TransferFileState = (typeof TRANSFER_FILE_STATES)[number];

/** Review link states (BPD §4.8). Expired is also shown as soon as expiresAt passes. */
export const REVIEW_LINK_STATES = ['active', 'paused', 'expired', 'revoked'] as const;
export type ReviewLinkState = (typeof REVIEW_LINK_STATES)[number];

export const REVIEW_LINK_TARGETS = ['assets', 'project'] as const;
export type ReviewLinkTarget = (typeof REVIEW_LINK_TARGETS)[number];

// ---------- Asset details pick-lists (P-25) ----------
export const CTA_OPTIONS = [
  'Learn more',
  'Shop now',
  'Sign up',
  'Book now',
  'Contact us',
  'Download',
  'Get offer',
  'Subscribe',
  'Apply now',
  'Watch more',
  'Other',
] as const;
export type CtaOption = (typeof CTA_OPTIONS)[number];

export const AD_LANGUAGES = [
  'English',
  'Hindi',
  'Kannada',
  'Tamil',
  'Telugu',
  'Malayalam',
  'Marathi',
  'Bengali',
  'Gujarati',
  'Punjabi',
  'Odia',
  'Urdu',
  'Other',
] as const;
export type AdLanguage = (typeof AD_LANGUAGES)[number];

export const AD_PLATFORMS = [
  'Facebook',
  'Instagram',
  'Google Ads',
  'YouTube',
  'LinkedIn',
  'X',
  'Other',
] as const;
export type AdPlatform = (typeof AD_PLATFORMS)[number];

export const AD_FORMATS = [
  'Feed image',
  'Feed video',
  'Story',
  'Reel',
  'Carousel card',
  'Banner',
  'Other',
] as const;
export type AdFormat = (typeof AD_FORMATS)[number];

/** Event types on an asset's History tab (P-42 step 2), used for its type filter. */
export const HISTORY_EVENT_TYPES = [
  'version_uploaded',
  'version_current',
  'processing',
  'review_link',
  'comment',
  'comment_status',
  'decision',
  'details_reset',
  'utm_saved',
] as const;
export type HistoryEventType = (typeof HISTORY_EVENT_TYPES)[number];

/** Comment status (BPD §4.9, FR-02). Replies have no status. Deleted is a flag, not a status. */
export const COMMENT_STATUSES = ['open', 'in_progress', 'resolved'] as const;
export type CommentStatus = (typeof COMMENT_STATUSES)[number];
/** How statuses are named in CM-10 / CM-11 and the status control. */
export const COMMENT_STATUS_LABELS: Record<CommentStatus, string> = {
  open: 'Open',
  in_progress: 'In progress',
  resolved: 'Resolved',
};
/** P-34 step 2: Visible to client (default) or Team only. */
export const COMMENT_VISIBILITIES = ['client', 'team'] as const;
export type CommentVisibility = (typeof COMMENT_VISIBILITIES)[number];
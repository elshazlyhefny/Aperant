/** zeenha fork: share verification facts and display states without exposing main-process data. */
export const VERIFICATION_EVIDENCE_SCHEMA_VERSION = 1;
export const VERIFICATION_RUN_STATES = ['started', 'passed', 'failed', 'skipped'] as const;
export const VERIFICATION_BASE_MODES = [
  'fresh_merged', 'fresh_contained', 'local_merged', 'local_contained', 'unmerged',
] as const;
/** Most severe first. */
export const VERIFICATION_FALLBACK_REASONS = [
  'temp_worktree_failed', 'base_missing', 'merge_failed', 'fetch_failed', 'fetched_ref_mismatch',
] as const;
export const VERIFICATION_FAILURE_KINDS = ['command_failed', 'base_conflict', 'timed_out'] as const;
export const VERIFICATION_DISPLAY_STATES = ['verified_fresh', 'fallback', 'failed', 'skipped', 'unavailable'] as const;
export const VERIFICATION_UNAVAILABLE_REASONS = [
  'missing', 'legacy', 'interrupted', 'corrupt', 'unknown', 'task_changed', 'base_changed', 'config_changed',
] as const;

export type VerificationRunState = (typeof VERIFICATION_RUN_STATES)[number];
export type VerificationBaseMode = (typeof VERIFICATION_BASE_MODES)[number];
export type VerificationFallbackReason = (typeof VERIFICATION_FALLBACK_REASONS)[number];
export type VerificationFailureKind = (typeof VERIFICATION_FAILURE_KINDS)[number];
export type VerificationDisplayState = (typeof VERIFICATION_DISPLAY_STATES)[number];
export type VerificationUnavailableReason = (typeof VERIFICATION_UNAVAILABLE_REASONS)[number];

export interface TaskVerificationEvidenceView {
  state: VerificationDisplayState;
  reason: VerificationFallbackReason | VerificationUnavailableReason | VerificationFailureKind | null;
  runState?: VerificationRunState;
  taskHead?: string | null;
  testedTree?: string | null;
  baseCommit?: string | null;
  baseRef?: string | null;
  fetchSucceeded?: boolean;
  baseMode?: VerificationBaseMode;
  fallbackReason?: VerificationFallbackReason | null;
  failureKind?: VerificationFailureKind;
  failedCommandIndex?: number | null;
  conflictedFileCount?: number | null;
  commandCount?: number;
  dirtyAtRun?: boolean | null;
  snapshot?: boolean;
  configFingerprint?: string;
  startedAt?: string;
  finishedAt?: string;
}

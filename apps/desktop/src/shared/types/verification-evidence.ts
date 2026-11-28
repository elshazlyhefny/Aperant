/** zeenha fork: share the verification record's version, states and allowed Git facts. */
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

export type VerificationRunState = (typeof VERIFICATION_RUN_STATES)[number];
export type VerificationBaseMode = (typeof VERIFICATION_BASE_MODES)[number];
export type VerificationFallbackReason = (typeof VERIFICATION_FALLBACK_REASONS)[number];
export type VerificationFailureKind = (typeof VERIFICATION_FAILURE_KINDS)[number];

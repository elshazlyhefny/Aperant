/**
 * zeenha fork: types for the read-only project readiness check. The main process
 * returns i18n keys and safe params only; the renderer translates them.
 */

export const READINESS_PHASES = ['spec', 'planning', 'coding', 'qa'] as const;

export type ReadinessPhase = (typeof READINESS_PHASES)[number];

export type ReadinessStatus = 'valid' | 'unavailable' | 'unverified' | 'warning' | 'not_applicable';

export type ReadinessCheckCode =
  | 'git.repository'
  | 'git.commit'
  | 'git.base_ref'
  | 'credentials.spec'
  | 'credentials.planning'
  | 'credentials.coding'
  | 'credentials.qa'
  | 'credentials.remote'
  | 'sandbox.mode';

/** Sections are subsets of the renderer's AppSection and ProjectSettingsSection. */
export type ReadinessFixAction =
  | { kind: 'app'; section: 'accounts' | 'agent' }
  | { kind: 'project'; section: 'general' | 'security' };

export interface ReadinessCheck {
  code: ReadinessCheckCode;
  status: ReadinessStatus;
  blocking: boolean;
  /** i18n key suffix under tasks:readiness.messages.*, e.g. 'gitNoCommit' */
  messageKey: string;
  /** i18n key suffix under tasks:readiness.guidance.* */
  guidanceKey?: string;
  /** Interpolation params only. Never secrets. Use null, not undefined, for absent values. */
  params?: Record<string, string | number | boolean | null>;
  fixAction?: ReadinessFixAction;
}

export interface ReadinessReport {
  version: 1;
  projectId: string;
  /** True when no check is status 'unavailable' && blocking */
  ready: boolean;
  checkedAt: number;
  checks: ReadinessCheck[];
}

export type ProjectReadinessReport = ReadinessReport;

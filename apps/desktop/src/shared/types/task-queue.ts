import type { DependencyBlockerReason } from '../utils/task-dependencies';

// zeenha fork: the queue owner and both consumers share these diagnostic codes and shapes.
export const QUEUE_WAIT_REASON_CODES = [
  'dependencies',
  'overlap_hold',
  'file_overlap',
  'unmerged_overlap',
  'scheduled',
  'starting',
  'promotion_failed',
  'account_capacity',
  'parallel_limit',
  'awaiting_pass',
  'owner_unavailable',
  'diagnostics_stale'
] as const;
export type QueueWaitReasonCode = (typeof QUEUE_WAIT_REASON_CODES)[number];

export const QUEUE_RETRY_KINDS = ['known_reset', 'estimated_backoff', 'unavailable'] as const;
export type QueueRetryKind = (typeof QUEUE_RETRY_KINDS)[number];

export interface QueueDependencyBlockerInfo {
  taskId: string;
  title: string;
  reason: DependencyBlockerReason;
}

export interface QueuedTaskDiagnostic {
  taskId: string;
  projectId: string;
  primary: QueueWaitReasonCode;
  reasons: QueueWaitReasonCode[];
  /** 1-based position among eligible tasks that have not been promoted. */
  position?: number;
  blockers?: QueueDependencyBlockerInfo[];
  holdUntilTaskId?: string;
  /** The task that touches the same files; set together with 'file_overlap' or 'unmerged_overlap'. */
  overlapsWith?: { taskId: string; title: string };
  retryAt?: number;
  retryKind?: QueueRetryKind;
}

export interface QueueDiagnosticsOwner {
  kind: 'desktop' | 'daemon';
  label: string;
  /** Internal ownership proof; omit before sending diagnostics to consumers. */
  token?: string;
}

export interface QueueDiagnosticsSnapshot {
  version: 1;
  projectId: string;
  projectPath?: string;
  owner: QueueDiagnosticsOwner;
  evaluatedAt: number;
  maxParallelTasks: number;
  inProgressCount: number;
  tasks: QueuedTaskDiagnostic[];
}

export type QueueDiagnosticsUnavailableDetail =
  | 'no_daemon'
  | 'desktop_owner'
  | 'no_snapshot'
  | 'token_mismatch'
  | 'too_old'
  | 'holder_stale'
  | 'other_project';

export type QueueWaitDiagnosticsResult =
  | { state: 'ok'; snapshot: QueueDiagnosticsSnapshot }
  | {
      state: 'owner_unavailable' | 'diagnostics_stale';
      projectId: string;
      detail: QueueDiagnosticsUnavailableDetail;
      owner?: Omit<QueueDiagnosticsOwner, 'token'>;
      evaluatedAt?: number;
    };

/** Queue state for one project, sent from the main-process task queue manager. */
export interface TaskQueueState {
  projectId: string;
  maxParallelTasks: number;
  inProgressCount: number;
  /**
   * zeenha fork: ai_review task ids whose agent is running (QA review or fixes).
   * They count toward maxParallelTasks, so the board's start check counts them too.
   */
  reviewRunningTaskIds?: string[];
  /**
   * zeenha fork: in_progress task ids left over from a previous app run with no agent.
   * They do not count toward maxParallelTasks, so the board's start check skips them.
   */
  idleInProgressTaskIds?: string[];
  /** Queued task ids, oldest first */
  queuedTaskIds: string[];
  /** Task ids skipped in the last pass because promotion failed */
  skippedTaskIds: string[];
  /** Set when another process (the daemon) runs this project's queue, so the desktop does not promote */
  lockedBy?: string;
  /** zeenha fork: ids the daemon reports running; only set together with lockedBy */
  lockedTaskIds?: string[];
  /**
   * zeenha fork: ms timestamp until which the queue starts no task because no
   * account has capacity (all rate limited, or a task just paused for an account).
   */
  capacityBlockedUntil?: number;
  /** zeenha fork: why the queue is waiting for capacity; only set together with capacityBlockedUntil */
  capacityBlockedReason?: string;
  /** zeenha fork: true when capacityBlockedUntil is a backoff guess, not a known reset time */
  capacityRetryEstimated?: boolean;
  /** zeenha fork: optional per-task wait reasons from the active queue owner. */
  waitDiagnostics?: QueueWaitDiagnosticsResult;
}

/** zeenha fork: main -> renderer outcome of a daemon stop request that did not take effect. */
export interface DaemonStopResultEvent {
  taskId: string;
  projectId: string;
  state: 'failed';
  reason: 'daemon-released' | 'timeout' | 'not-running-on-daemon' | 'no-daemon' | 'invalid-task';
}

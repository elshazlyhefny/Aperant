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
}

/** zeenha fork: main -> renderer outcome of a daemon stop request that did not take effect. */
export interface DaemonStopResultEvent {
  taskId: string;
  projectId: string;
  state: 'failed';
  reason: 'daemon-released' | 'timeout' | 'not-running-on-daemon' | 'no-daemon' | 'invalid-task';
}

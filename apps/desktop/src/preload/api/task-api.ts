import { ipcRenderer } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants';
import type {
  Task,
  IPCResult,
  TaskStartOptions,
  TaskStatus,
  TaskRecoveryResult,
  ImplementationPlan,
  TaskMetadata,
  TaskLogs,
  TaskLogsDelta,
  ReviewReason,
  MergeProgress,
  SupportedIDE,
  SupportedTerminal,
  WorktreeCreatePROptions,
  WorktreeCreatePRResult,
  WorktreeRefreshVerificationOptions,
  WorktreeRefreshVerificationResult,
  TaskCompletionGaps,
  ImageAttachment
} from '../../shared/types';
import type { DeliveryReceipt } from '../../shared/types/delivery-receipt';
import type { OwnerDecisionRequest } from '../../shared/utils/owner-decision';
import type { TaskVerificationEvidenceView } from '../../shared/types/verification-evidence';
import type { TaskRunMetrics, ProjectRunMetrics } from '../../shared/types/run-metrics';
import type { TaskQueueState, DaemonStopResultEvent, QueueWaitDiagnosticsResult } from '../../shared/types/task-queue';

export interface TaskAPI {
  // Task Operations
  getTasks: (projectId: string, options?: { forceRefresh?: boolean }) => Promise<IPCResult<Task[]>>;
  createTask: (
    projectId: string,
    title: string,
    description: string,
    metadata?: TaskMetadata
  ) => Promise<IPCResult<Task>>;
  deleteTask: (taskId: string) => Promise<IPCResult>;
  updateTask: (
    taskId: string,
    updates: { title?: string; description?: string }
  ) => Promise<IPCResult<Task>>;
  startTask: (taskId: string, options?: TaskStartOptions) => void;
  stopTask: (taskId: string) => void;
  submitReview: (
    taskId: string,
    approved: boolean,
    feedback?: string,
    images?: ImageAttachment[]
  ) => Promise<IPCResult>;
  updateTaskStatus: (
    taskId: string,
    status: TaskStatus,
    options?: { forceCleanup?: boolean; keepWorktree?: boolean }
  ) => Promise<IPCResult & { worktreeExists?: boolean; worktreePath?: string }>;
  checkTaskCompletion: (taskId: string) => Promise<IPCResult<TaskCompletionGaps | null>>;
  acceptIncompleteTask: (taskId: string, key: string) => Promise<IPCResult>;
  recoverStuckTask: (
    taskId: string,
    options?: import('../../shared/types').TaskRecoveryOptions
  ) => Promise<IPCResult<TaskRecoveryResult>>;
  checkTaskRunning: (taskId: string) => Promise<IPCResult<boolean>>;
  resumePausedTask: (taskId: string) => Promise<IPCResult>;

  // Worktree Change Detection
  checkWorktreeChanges: (taskId: string) => Promise<IPCResult<{ hasChanges: boolean; worktreePath?: string; changedFileCount?: number }>>;
  /** zeenha fork: discard a failed task's plan so the next start plans again. */
  resetTaskPlan: (taskId: string) => Promise<IPCResult>;
  getOpenDecision: (taskId: string) => Promise<IPCResult<OwnerDecisionRequest | null>>;

  // Image Operations
  loadImageThumbnail: (projectPath: string, specId: string, imagePath: string) => Promise<IPCResult<string>>;

  // Workspace Management (for human review)
  getWorktreeStatus: (taskId: string) => Promise<IPCResult<import('../../shared/types').WorktreeStatus>>;
  getWorktreeDiff: (taskId: string) => Promise<IPCResult<import('../../shared/types').WorktreeDiff>>;
  mergeWorktree: (taskId: string, options?: { noCommit?: boolean }) => Promise<IPCResult<import('../../shared/types').WorktreeMergeResult>>;
  mergeWorktreePreview: (taskId: string) => Promise<IPCResult<import('../../shared/types').WorktreeMergeResult>>;
  discardWorktree: (taskId: string, skipStatusChange?: boolean) => Promise<IPCResult<import('../../shared/types').WorktreeDiscardResult>>;
  discardOrphanedWorktree: (projectId: string, specName: string) => Promise<IPCResult<import('../../shared/types').WorktreeDiscardResult>>;
  clearStagedState: (taskId: string) => Promise<IPCResult<{ cleared: boolean }>>;
  listWorktrees: (projectId: string, options?: { includeStats?: boolean }) => Promise<IPCResult<import('../../shared/types').WorktreeListResult>>;
  cleanupMergedWorktrees: (projectId?: string) => Promise<IPCResult<import('../../shared/types').MergedCleanupOutcome[]>>;
  getPRFeedback: (taskId: string) => Promise<IPCResult<import('../../shared/types').PRFeedbackResult> & { code?: string }>;
  startPRFollowUp: (taskId: string, itemIds: string[], expectedHeadSha: string) => Promise<IPCResult<import('../../shared/types').StartPRFollowUpResult> & { code?: string }>;
  worktreeOpenInIDE: (worktreePath: string, ide: SupportedIDE, customPath?: string) => Promise<IPCResult<{ opened: boolean }>>;
  worktreeOpenInTerminal: (worktreePath: string, terminal: SupportedTerminal, customPath?: string) => Promise<IPCResult<{ opened: boolean }>>;
  worktreeDetectTools: () => Promise<IPCResult<{ ides: Array<{ id: string; name: string; path: string; installed: boolean }>; terminals: Array<{ id: string; name: string; path: string; installed: boolean }> }>>;
  archiveTasks: (projectId: string, taskIds: string[], version?: string) => Promise<IPCResult<boolean>>;
  unarchiveTasks: (projectId: string, taskIds: string[]) => Promise<IPCResult<boolean>>;
  createWorktreePR: (taskId: string, options?: WorktreeCreatePROptions) => Promise<IPCResult<WorktreeCreatePRResult>>;
  refreshWorktreeVerification: (taskId: string, options?: WorktreeRefreshVerificationOptions) => Promise<IPCResult<WorktreeRefreshVerificationResult>>;
  suggestWorktreePRTitle: (taskId: string, targetBranch?: string) => Promise<IPCResult<string | null>>;

  // Task Event Listeners
  // Note: projectId is optional for backward compatibility - events without projectId will still work
  onTaskProgress: (callback: (taskId: string, plan: ImplementationPlan, projectId?: string) => void) => () => void;
  onTaskError: (callback: (taskId: string, error: string, projectId?: string) => void) => () => void;
  onTaskLog: (callback: (taskId: string, log: string, projectId?: string) => void) => () => void;
  onTaskListChanged: (callback: (projectId: string) => void) => () => void;
  onTaskStatusChange: (callback: (taskId: string, status: TaskStatus, projectId?: string, reviewReason?: ReviewReason, failureReason?: string) => void) => () => void;
  onTaskExecutionProgress: (
    callback: (taskId: string, progress: import('../../shared/types').ExecutionProgress, projectId?: string) => void
  ) => () => void;

  // Task Queue
  getTaskQueueState: (projectId: string) => Promise<IPCResult<TaskQueueState>>;
  // zeenha fork: refresh per-task wait reasons without running a queue pass.
  getTaskQueueDiagnostics: (projectId: string) => Promise<IPCResult<QueueWaitDiagnosticsResult>>;
  onTaskQueueStateChange: (callback: (state: TaskQueueState) => void) => () => void;
  daemonStopTask: (taskId: string) => Promise<IPCResult>;
  onDaemonStopResult: (callback: (event: DaemonStopResultEvent) => void) => () => void;

  // Task Phase Logs
  getTaskLogs: (projectId: string, specId: string) => Promise<IPCResult<TaskLogs | null>>;
  getTaskRunMetrics: (projectId: string, specId: string) => Promise<IPCResult<TaskRunMetrics | null>>;
  getTaskDeliveryReceipts: (projectId: string, specId: string) => Promise<IPCResult<DeliveryReceipt[]>>;
  getTaskVerificationEvidence: (projectId: string, specId: string) => Promise<IPCResult<TaskVerificationEvidenceView>>;
  // zeenha fork: project-wide delivery and token metrics
  getProjectRunMetrics: (projectId: string, periodDays: number | null) => Promise<IPCResult<ProjectRunMetrics | null>>;
  watchTaskLogs: (projectId: string, specId: string) => Promise<IPCResult>;
  unwatchTaskLogs: (specId: string) => Promise<IPCResult>;
  onTaskLogsChanged: (callback: (specId: string, logs: TaskLogs) => void) => () => void;
  onTaskLogsAppended: (callback: (specId: string, delta: TaskLogsDelta) => void) => () => void;

  // Merge Progress Events
  onMergeProgress: (callback: (taskId: string, progress: MergeProgress) => void) => () => void;
}

export const createTaskAPI = (): TaskAPI => ({
  // Task Operations
  getTasks: (projectId: string, options?: { forceRefresh?: boolean }): Promise<IPCResult<Task[]>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_LIST, projectId, options),

  createTask: (
    projectId: string,
    title: string,
    description: string,
    metadata?: TaskMetadata
  ): Promise<IPCResult<Task>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_CREATE, projectId, title, description, metadata),

  deleteTask: (taskId: string): Promise<IPCResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_DELETE, taskId),

  updateTask: (
    taskId: string,
    updates: { title?: string; description?: string }
  ): Promise<IPCResult<Task>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_UPDATE, taskId, updates),

  startTask: (taskId: string, options?: TaskStartOptions): void =>
    ipcRenderer.send(IPC_CHANNELS.TASK_START, taskId, options),

  stopTask: (taskId: string): void =>
    ipcRenderer.send(IPC_CHANNELS.TASK_STOP, taskId),

  submitReview: (
    taskId: string,
    approved: boolean,
    feedback?: string,
    images?: ImageAttachment[]
  ): Promise<IPCResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_REVIEW, taskId, approved, feedback, images),

  updateTaskStatus: (
    taskId: string,
    status: TaskStatus,
    options?: { forceCleanup?: boolean; keepWorktree?: boolean }
  ): Promise<IPCResult & { worktreeExists?: boolean; worktreePath?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_UPDATE_STATUS, taskId, status, options),

  checkTaskCompletion: (taskId: string): Promise<IPCResult<TaskCompletionGaps | null>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_CHECK_COMPLETION, taskId),

  acceptIncompleteTask: (taskId: string, key: string): Promise<IPCResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_ACCEPT_INCOMPLETE, taskId, key),

  recoverStuckTask: (
    taskId: string,
    options?: import('../../shared/types').TaskRecoveryOptions
  ): Promise<IPCResult<TaskRecoveryResult>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_RECOVER_STUCK, taskId, options),

  checkTaskRunning: (taskId: string): Promise<IPCResult<boolean>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_CHECK_RUNNING, taskId),

  resumePausedTask: (taskId: string): Promise<IPCResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_RESUME_PAUSED, taskId),

  // Worktree Change Detection
  checkWorktreeChanges: (taskId: string): Promise<IPCResult<{ hasChanges: boolean; worktreePath?: string; changedFileCount?: number }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_CHECK_WORKTREE_CHANGES, taskId),

  getOpenDecision: (taskId: string): Promise<IPCResult<OwnerDecisionRequest | null>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_GET_OPEN_DECISION, taskId),

  resetTaskPlan: (taskId: string): Promise<IPCResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_RESET_PLAN, taskId),

  // Image Operations
  loadImageThumbnail: (projectPath: string, specId: string, imagePath: string): Promise<IPCResult<string>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_LOAD_IMAGE_THUMBNAIL, projectPath, specId, imagePath),

  // Workspace Management
  getWorktreeStatus: (taskId: string): Promise<IPCResult<import('../../shared/types').WorktreeStatus>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_STATUS, taskId),

  getWorktreeDiff: (taskId: string): Promise<IPCResult<import('../../shared/types').WorktreeDiff>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_DIFF, taskId),

  mergeWorktree: (taskId: string, options?: { noCommit?: boolean }): Promise<IPCResult<import('../../shared/types').WorktreeMergeResult>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_MERGE, taskId, options),

  mergeWorktreePreview: (taskId: string): Promise<IPCResult<import('../../shared/types').WorktreeMergeResult>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_MERGE_PREVIEW, taskId),

  discardWorktree: (taskId: string, skipStatusChange?: boolean): Promise<IPCResult<import('../../shared/types').WorktreeDiscardResult>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_DISCARD, taskId, skipStatusChange),

  discardOrphanedWorktree: (projectId: string, specName: string): Promise<IPCResult<import('../../shared/types').WorktreeDiscardResult>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_DISCARD_ORPHAN, projectId, specName),

  clearStagedState: (taskId: string): Promise<IPCResult<{ cleared: boolean }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_CLEAR_STAGED_STATE, taskId),

  listWorktrees: (projectId: string, options?: { includeStats?: boolean }): Promise<IPCResult<import('../../shared/types').WorktreeListResult>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_LIST_WORKTREES, projectId, options),

  cleanupMergedWorktrees: (projectId?: string): Promise<IPCResult<import('../../shared/types').MergedCleanupOutcome[]>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_CLEANUP_MERGED_WORKTREES, projectId),

  getPRFeedback: (taskId: string): Promise<IPCResult<import('../../shared/types').PRFeedbackResult> & { code?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_PR_FEEDBACK_GET, taskId),

  startPRFollowUp: (taskId: string, itemIds: string[], expectedHeadSha: string): Promise<IPCResult<import('../../shared/types').StartPRFollowUpResult> & { code?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_PR_FOLLOWUP_START, taskId, itemIds, expectedHeadSha),

  worktreeOpenInIDE: (worktreePath: string, ide: SupportedIDE, customPath?: string): Promise<IPCResult<{ opened: boolean }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_OPEN_IN_IDE, worktreePath, ide, customPath),

  worktreeOpenInTerminal: (worktreePath: string, terminal: SupportedTerminal, customPath?: string): Promise<IPCResult<{ opened: boolean }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_OPEN_IN_TERMINAL, worktreePath, terminal, customPath),

  worktreeDetectTools: (): Promise<IPCResult<{ ides: Array<{ id: string; name: string; path: string; installed: boolean }>; terminals: Array<{ id: string; name: string; path: string; installed: boolean }> }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_DETECT_TOOLS),

  archiveTasks: (projectId: string, taskIds: string[], version?: string): Promise<IPCResult<boolean>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_ARCHIVE, projectId, taskIds, version),

  unarchiveTasks: (projectId: string, taskIds: string[]): Promise<IPCResult<boolean>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_UNARCHIVE, projectId, taskIds),

  createWorktreePR: (taskId: string, options?: WorktreeCreatePROptions): Promise<IPCResult<WorktreeCreatePRResult>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_CREATE_PR, taskId, options),

  refreshWorktreeVerification: (taskId: string, options?: WorktreeRefreshVerificationOptions): Promise<IPCResult<WorktreeRefreshVerificationResult>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_REFRESH_VERIFICATION, taskId, options),

  suggestWorktreePRTitle: (taskId: string, targetBranch?: string): Promise<IPCResult<string | null>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_WORKTREE_SUGGEST_PR_TITLE, taskId, targetBranch),

  // Task Event Listeners
  onTaskProgress: (
    callback: (taskId: string, plan: ImplementationPlan, projectId?: string) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      taskId: string,
      plan: ImplementationPlan,
      projectId?: string
    ): void => {
      callback(taskId, plan, projectId);
    };
    ipcRenderer.on(IPC_CHANNELS.TASK_PROGRESS, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TASK_PROGRESS, handler);
    };
  },

  onTaskError: (
    callback: (taskId: string, error: string, projectId?: string) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      taskId: string,
      error: string,
      projectId?: string
    ): void => {
      callback(taskId, error, projectId);
    };
    ipcRenderer.on(IPC_CHANNELS.TASK_ERROR, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TASK_ERROR, handler);
    };
  },

  onTaskLog: (
    callback: (taskId: string, log: string, projectId?: string) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      taskId: string,
      log: string,
      projectId?: string
    ): void => {
      callback(taskId, log, projectId);
    };
    ipcRenderer.on(IPC_CHANNELS.TASK_LOG, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TASK_LOG, handler);
    };
  },

  onTaskStatusChange: (
    callback: (taskId: string, status: TaskStatus, projectId?: string, reviewReason?: ReviewReason, failureReason?: string) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      taskId: string,
      status: TaskStatus,
      projectId?: string,
      reviewReason?: ReviewReason,
      failureReason?: string
    ): void => {
      // zeenha fork: the reason is passed only for a Failed task
      if (failureReason !== undefined) {
        callback(taskId, status, projectId, reviewReason, failureReason);
      } else {
        callback(taskId, status, projectId, reviewReason);
      }
    };
    ipcRenderer.on(IPC_CHANNELS.TASK_STATUS_CHANGE, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TASK_STATUS_CHANGE, handler);
    };
  },

  onTaskListChanged: (callback: (projectId: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, projectId: string): void => callback(projectId);
    ipcRenderer.on(IPC_CHANNELS.TASK_LIST_CHANGED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TASK_LIST_CHANGED, handler);
    };
  },

  getTaskQueueState: (projectId: string): Promise<IPCResult<TaskQueueState>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_QUEUE_GET_STATE, projectId),

  // zeenha fork: read the active owner's diagnostics for this project.
  getTaskQueueDiagnostics: (projectId: string): Promise<IPCResult<QueueWaitDiagnosticsResult>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_QUEUE_GET_DIAGNOSTICS, projectId),

  onTaskQueueStateChange: (callback: (state: TaskQueueState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: TaskQueueState): void => {
      callback(state);
    };
    ipcRenderer.on(IPC_CHANNELS.TASK_QUEUE_STATE_CHANGE, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TASK_QUEUE_STATE_CHANGE, handler);
    };
  },

  daemonStopTask: (taskId: string): Promise<IPCResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_DAEMON_STOP, taskId),

  onDaemonStopResult: (callback: (event: DaemonStopResultEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, result: DaemonStopResultEvent): void => {
      callback(result);
    };
    ipcRenderer.on(IPC_CHANNELS.TASK_DAEMON_STOP_RESULT, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TASK_DAEMON_STOP_RESULT, handler);
    };
  },

  onTaskExecutionProgress: (
    callback: (taskId: string, progress: import('../../shared/types').ExecutionProgress, projectId?: string) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      taskId: string,
      progress: import('../../shared/types').ExecutionProgress,
      projectId?: string
    ): void => {
      callback(taskId, progress, projectId);
    };
    ipcRenderer.on(IPC_CHANNELS.TASK_EXECUTION_PROGRESS, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TASK_EXECUTION_PROGRESS, handler);
    };
  },

  // Task Phase Logs
  getTaskLogs: (projectId: string, specId: string): Promise<IPCResult<TaskLogs | null>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_LOGS_GET, projectId, specId),

  getTaskRunMetrics: (projectId: string, specId: string): Promise<IPCResult<TaskRunMetrics | null>> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_RUN_METRICS_GET, projectId, specId),

  // zeenha fork: history is scoped by the displayed task's project and spec.
  getTaskDeliveryReceipts: (projectId, specId) =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_DELIVERY_RECEIPTS_GET, projectId, specId),

  // zeenha fork: expose the read-only QA evidence view for the displayed task.
  getTaskVerificationEvidence: (projectId, specId) =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_VERIFICATION_EVIDENCE_GET, projectId, specId),

  // zeenha fork: project-wide delivery and token metrics
  getProjectRunMetrics: (projectId: string, periodDays: number | null): Promise<IPCResult<ProjectRunMetrics | null>> =>
    ipcRenderer.invoke(IPC_CHANNELS.PROJECT_RUN_METRICS_GET, projectId, { periodDays }),

  watchTaskLogs: (projectId: string, specId: string): Promise<IPCResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_LOGS_WATCH, projectId, specId),

  unwatchTaskLogs: (specId: string): Promise<IPCResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TASK_LOGS_UNWATCH, specId),

  onTaskLogsChanged: (
    callback: (specId: string, logs: TaskLogs) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      specId: string,
      logs: TaskLogs
    ): void => {
      callback(specId, logs);
    };
    ipcRenderer.on(IPC_CHANNELS.TASK_LOGS_CHANGED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TASK_LOGS_CHANGED, handler);
    };
  },

  onTaskLogsAppended: (
    callback: (specId: string, delta: TaskLogsDelta) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      specId: string,
      delta: TaskLogsDelta
    ): void => {
      callback(specId, delta);
    };
    ipcRenderer.on(IPC_CHANNELS.TASK_LOGS_APPENDED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TASK_LOGS_APPENDED, handler);
    };
  },

  // Merge Progress Events
  onMergeProgress: (
    callback: (taskId: string, progress: MergeProgress) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      taskId: string,
      progress: MergeProgress
    ): void => {
      callback(taskId, progress);
    };
    ipcRenderer.on(IPC_CHANNELS.TASK_MERGE_PROGRESS, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.TASK_MERGE_PROGRESS, handler);
    };
  }
});

/**
 * Mock implementation for task operations
 */

import type { IPCResult, TaskRecoveryOptions } from '../../../shared/types';
import type { TaskVerificationEvidenceView } from '../../../shared/types/verification-evidence';
import { mockTasks } from './mock-data';

export const taskMock = {
  getTasks: async (projectId: string) => ({
    success: true,
    data: mockTasks.filter(t => t.projectId === projectId)
  }),

  createTask: async (projectId: string, title: string, description: string) => ({
    success: true,
    data: {
      id: `task-${Date.now()}`,
      projectId,
      specId: `00${mockTasks.length + 1}-new-task`,
      title,
      description,
      status: 'backlog' as const,
      subtasks: [],
      logs: [],
      createdAt: new Date(),
      updatedAt: new Date()
    }
  }),

  deleteTask: async () => ({ success: true }),

  updateTask: async (_taskId: string, updates: { title?: string; description?: string }) => ({
    success: true,
    data: {
      id: _taskId,
      projectId: 'mock-project-1',
      specId: '001-updated',
      title: updates.title || 'Updated Task',
      description: updates.description || 'Updated description',
      status: 'backlog' as const,
      subtasks: [],
      logs: [],
      createdAt: new Date(),
      updatedAt: new Date()
    }
  }),

  startTask: () => {
    console.warn('[Browser Mock] startTask called');
  },

  stopTask: () => {
    console.warn('[Browser Mock] stopTask called');
  },

  submitReview: async () => ({ success: true }),

  // Task archive operations
  archiveTasks: async () => ({ success: true, data: true }),
  unarchiveTasks: async () => ({ success: true, data: true }),

  // Task status operations
  checkTaskCompletion: async () => ({ success: true, data: null }),
  acceptIncompleteTask: async () => ({ success: true }),
  updateTaskStatus: async (_taskId: string, _status: string, _options?: { forceCleanup?: boolean }) => ({ success: true }),

  getPRFeedback: async () => ({ success: false, error: 'Not available in browser mode' }),

  startPRFollowUp: async (_taskId: string, _itemIds: string[], _expectedHeadSha: string) => ({ success: false, error: 'Not available in browser mode' }),

  recoverStuckTask: async (taskId: string, options?: TaskRecoveryOptions) => ({
    success: true,
    data: {
      taskId,
      recovered: true,
      newStatus: options?.targetStatus || 'backlog',
      message: '[Browser Mock] Task recovered successfully'
    }
  }),

  checkTaskRunning: async () => ({ success: true, data: false }),

  resumePausedTask: async () => ({ success: true }),

  // Worktree change detection
  resetTaskPlan: async (_taskId: string) => ({ success: true }),
  getOpenDecision: async (_taskId: string) => ({ success: true, data: null }),

  checkWorktreeChanges: async (_taskId: string) => ({
    success: true as const,
    data: { hasChanges: false }
  }),

  // Image operations
  loadImageThumbnail: async (_projectPath: string, _specId: string, _imagePath: string) => ({
    success: false,
    error: 'Image loading not available in browser mode'
  }),

  // Task logs operations
  getTaskLogs: async () => ({
    success: true,
    data: null
  }),

  // zeenha fork: browser previews have no persisted delivery history.
  getTaskDeliveryReceipts: async (_projectId: string, _specId: string) => ({
    success: true,
    data: []
  }),

  // zeenha fork: browser previews have no persisted QA evidence.
  getTaskVerificationEvidence: async (
    _projectId: string,
    _specId: string
  ): Promise<IPCResult<TaskVerificationEvidenceView>> => ({
    success: true,
    data: { state: 'unavailable', reason: 'missing' }
  }),

  getTaskRunMetrics: async () => ({
    success: true,
    data: null
  }),

  // zeenha fork: project-wide delivery and token metrics
  getProjectRunMetrics: async () => ({
    success: true,
    data: null
  }),

  watchTaskLogs: async () => ({ success: true }),

  unwatchTaskLogs: async () => ({ success: true }),

  // Event Listeners (no-op in browser)
  onTaskProgress: () => () => {},
  onTaskError: () => () => {},
  onTaskLog: () => () => {},
  onTaskStatusChange: () => () => {},
  onTaskListChanged: () => () => {},
  getTaskQueueState: async () => ({
    success: true,
    data: { projectId: '', maxParallelTasks: 0, inProgressCount: 0, queuedTaskIds: [], skippedTaskIds: [] }
  }),
  // zeenha fork: browser mode cannot inspect a queue owner.
  getTaskQueueDiagnostics: async (projectId: string) => ({
    success: true,
    data: { state: 'owner_unavailable' as const, projectId, detail: 'no_daemon' as const }
  }),
  onTaskQueueStateChange: () => () => {},
  daemonStopTask: async () => ({ success: false, error: 'Not available in browser mode' }),
  onDaemonStopResult: () => () => {},
  onTaskExecutionProgress: () => () => {},
  onTaskLogsChanged: () => () => {},
  onTaskLogsAppended: () => () => {},
  onMergeProgress: () => () => {}
};

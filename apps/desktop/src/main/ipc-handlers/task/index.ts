/**
 * Task handlers module
 *
 * This module organizes all task-related IPC handlers into logical groups:
 * - CRUD operations (create, read, update, delete)
 * - Execution management (start, stop, review, status, recovery)
 * - Worktree operations (status, diff, merge, discard, list)
 * - Worktree tools (detect IDEs/terminals, open in IDE/terminal)
 * - Logs management (get, watch, unwatch)
 */

import { BrowserWindow } from 'electron';
import { AgentManager } from '../../agent';
import { registerTaskCRUDHandlers } from './crud-handlers';
import { registerTaskExecutionHandlers } from './execution-handlers';
import { registerWorktreeHandlers } from './worktree-handlers';
import { registerWorktreeToolHandlers } from './tool-handlers';
import { registerTaskLogsHandlers } from './logs-handlers';
import { registerTaskDeliveryReceiptsHandlers } from './delivery-receipts-handlers';
import { registerTaskVerificationEvidenceHandlers } from './verification-evidence-handlers';
import { registerProjectRunMetricsHandlers } from './project-run-metrics-handlers';
import { registerTaskArchiveHandlers } from './archive-handlers';
import { registerCompletionGateHandlers } from './completion-gate';
import { registerMergedCleanupHandlers } from './merged-cleanup-handlers';
import { registerPRFollowUpHandlers } from './pr-followup-handlers';

/**
 * Register all task-related IPC handlers
 */
export function registerTaskHandlers(
  agentManager: AgentManager,
  getMainWindow: () => BrowserWindow | null
): void {
  // Register CRUD handlers (create, read, update, delete)
  registerTaskCRUDHandlers(agentManager);

  // Register execution handlers (start, stop, review, status management, recovery)
  registerTaskExecutionHandlers(agentManager, getMainWindow);

  // Register worktree handlers (status, diff, merge, discard, list)
  registerWorktreeHandlers(getMainWindow);

  // Register worktree tool handlers (detect tools, open in IDE/terminal)
  registerWorktreeToolHandlers();

  // Register logs handlers (get, watch, unwatch)
  registerTaskLogsHandlers(getMainWindow);

  // zeenha fork: read-only delivery history, separate from task logs and status.
  registerTaskDeliveryReceiptsHandlers();

  // zeenha fork: read QA verification evidence without updating the task or repository.
  registerTaskVerificationEvidenceHandlers();

  // zeenha fork: project-wide delivery and token metrics
  registerProjectRunMetricsHandlers();

  // Register archive handlers (archive, unarchive)
  registerTaskArchiveHandlers();

  // zeenha fork: no Done and no PR for unfinished or unreviewed work without the user's approval
  registerCompletionGateHandlers();

  // zeenha fork: remove worktrees whose PR merged (IPC + background timer)
  registerMergedCleanupHandlers(agentManager);

  // zeenha fork: send failing CI / PR review feedback back to the task's worktree
  registerPRFollowUpHandlers(agentManager);
}

// Export shared utilities for use by other modules if needed
export { findTaskAndProject } from './shared';

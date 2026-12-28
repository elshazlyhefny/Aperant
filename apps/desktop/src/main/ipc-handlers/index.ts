/**
 * IPC Handlers Module Index
 *
 * This module exports a single setup function that registers all IPC handlers
 * organized by domain into separate handler modules.
 */

import { ipcMain, type BrowserWindow } from 'electron';
import { installIpcSenderGuard } from '../ipc-sender-validation';
import { AgentManager } from '../agent';
import { TerminalManager } from '../terminal-manager';

// Import all handler registration functions
import { registerProjectHandlers } from './project-handlers';
import { registerTaskHandlers } from './task-handlers';
import { registerTerminalHandlers } from './terminal-handlers';
import { registerAgenteventsHandlers } from './agent-events-handlers';
import { registerSettingsHandlers } from './settings-handlers';
import { registerProviderAccountHandlers } from './provider-account-handlers';
import { registerFileHandlers } from './file-handlers';
import { registerRoadmapHandlers } from './roadmap-handlers';
import { registerContextHandlers } from './context-handlers';
import { registerEnvHandlers } from './env-handlers';
import { registerLinearHandlers } from './linear-handlers';
import { registerJiraHandlers } from './jira/jira-handlers';
import { registerAzureBoardsHandlers } from './azuredevops/boards-handlers';
import { registerGithubHandlers } from './github-handlers';
import { registerGitlabHandlers } from './gitlab-handlers';
import { registerBitbucketHandlers } from './bitbucket-handlers';
import { registerAzureDevOpsHandlers } from './azuredevops-handlers';
import { registerIdeationHandlers } from './ideation-handlers';
import { registerChangelogHandlers } from './changelog-handlers';
import { registerInsightsHandlers } from './insights-handlers';
import { registerMemoryHandlers } from './memory-handlers';
import { registerAppUpdateHandlers } from './app-update-handlers';
import { registerDebugHandlers } from './debug-handlers';
import { registerClaudeCodeHandlers } from './claude-code-handlers';
import { registerSandboxHandlers } from './sandbox-handlers';
import { registerReadinessHandlers } from './readiness-handlers';
import { registerMcpHandlers } from './mcp-handlers';
import { registerProfileHandlers } from './profile-handlers';
import { registerScreenshotHandlers } from './screenshot-handlers';
import { registerTerminalWorktreeIpcHandlers } from './terminal';
import { registerCodexAuthHandlers } from './codex-auth-handlers';
import { registerScheduleHandlers } from './schedule-handlers';
import type { ScheduleService } from '../schedule-service';
import { notificationService } from '../notification-service';
import { setAgentManagerRef, safeSendToRenderer } from './utils';
import { IPC_CHANNELS } from '../../shared/constants';
import type { IPCResult, QueueWaitDiagnosticsResult, TaskQueueState } from '../../shared/types';
import { projectStore } from '../project-store';
import { taskStateManager } from '../task-state-manager';
import { registerDaemonStopHandlers } from './daemon-stop-handlers';
import { taskQueueManager, capacityStopFor } from '../task-queue-manager';
import { checkTaskCapacity } from '../queue-capacity';
import { readSettingsFile } from '../settings-utils';
import { getClaudeProfileManager } from '../claude-profile-manager';
import { getUsageMonitor } from '../claude-profile/usage-monitor';
import { ensureQueueLock } from '../desktop-queue-lock';
import { resolveQueueWaitDiagnostics } from '../queue-diagnostics-resolver';
import { formatLockHolder } from '../utils/project-queue-lock';
import { readServeRunningTaskIds } from '../utils/serve-running-file';
import { applyTaskStatusUpdate } from './task/execution-handlers';

/**
 * Setup all IPC handlers across all domains
 *
 * @param agentManager - The agent manager instance
 * @param terminalManager - The terminal manager instance
 * @param getMainWindow - Function to get the main BrowserWindow
 */
export function setupIpcHandlers(
  agentManager: AgentManager,
  terminalManager: TerminalManager,
  getMainWindow: () => BrowserWindow | null
): ScheduleService {
  // Every channel registered through ipcMain is now checked for a trusted sender
  // before dispatch, so new handlers are guarded by default. The per-handler
  // assertTrustedSender calls in terminal/file/settings handlers stay as belt-and-braces.
  installIpcSenderGuard(ipcMain);

  // Initialize notification service
  notificationService.initialize(getMainWindow);

  // Wire up agent manager for circuit breaker cleanup
  setAgentManagerRef(agentManager);

  // zeenha fork: attach the active owner's read-only diagnostics to both queue state paths.
  const withWaitDiagnostics = (projectId: string, state: TaskQueueState): TaskQueueState => ({
    ...state,
    waitDiagnostics: resolveQueueWaitDiagnostics(projectId),
  });

  // zeenha fork: the task queue runs in main so queued tasks start whichever view
  // (or no window) is open, instead of depending on a renderer component.
  taskQueueManager.configure({
    getProjects: () => projectStore.getProjects(),
    getTasks: (projectId) => projectStore.getTasks(projectId),
    promote: (taskId) => applyTaskStatusUpdate(agentManager, getMainWindow, taskId, 'in_progress'),
    // zeenha fork: a task in QA (ai_review) still holds its parallel slot
    isRunning: (taskId) => agentManager.isRunning(taskId),
    // zeenha fork: an in_progress task left over from before a restart frees its slot
    hasRunThisSession: (taskId) => agentManager.hasRunThisSession(taskId),
    // zeenha fork: continue tasks that stopped when the app closed or an account ran out
    autoResume: true,
    emitState: (projectId, state) =>
      safeSendToRenderer(getMainWindow, IPC_CHANNELS.TASK_QUEUE_STATE_CHANGE, withWaitDiagnostics(projectId, state)),
    canProcess: (projectId) => {
      const project = projectStore.getProject(projectId);
      if (!project) return { ok: true };
      const lock = ensureQueueLock(project);
      if (lock.ok) return { ok: true };
      const heldBy = formatLockHolder(lock.holder);
      // zeenha fork: tell the board which tasks the daemon runs
      return lock.holder?.kind === 'daemon'
        ? { ok: false, heldBy, runningTaskIds: readServeRunningTaskIds(project.path) }
        : { ok: false, heldBy };
    },
    // zeenha fork: do not start a task while every account it can use is rate limited
    checkCapacity: (_projectId, task) =>
      checkTaskCapacity(task, () => {
        const manager = getClaudeProfileManager();
        return {
          accounts: readSettingsFile()?.providerAccounts ?? [],
          autoSwitch: manager.getAutoSwitchSettings(),
          profileLimit: (profileId) => manager.isProfileRateLimited(profileId),
          usage: getUsageMonitor().getCachedProfileUsage(),
        };
      }),
  });
  taskStateManager.onStatusEmitted((taskId, status, projectId, reviewReason, failureReason) => {
    // zeenha fork: a task that paused for an account or failed on a rate limit cools the queue down
    const capacityStop = capacityStopFor(status, reviewReason, failureReason);
    void taskQueueManager.onTaskStatusChanged(taskId, status, projectId, capacityStop);
  });
  ipcMain.handle(
    IPC_CHANNELS.TASK_QUEUE_GET_STATE,
    async (_, projectId: string): Promise<IPCResult<TaskQueueState>> => {
      try {
        return { success: true, data: withWaitDiagnostics(projectId, taskQueueManager.getStateWithLock(projectId)) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );

  // zeenha fork: refresh diagnostics without going through the queue state lock check.
  ipcMain.handle(
    IPC_CHANNELS.TASK_QUEUE_GET_DIAGNOSTICS,
    (_, projectId: unknown): IPCResult<QueueWaitDiagnosticsResult> => {
      if (typeof projectId !== 'string' || projectId.length === 0) {
        return { success: false, error: 'Invalid project id' };
      }
      return { success: true, data: resolveQueueWaitDiagnostics(projectId) };
    }
  );

  // zeenha fork: stop a daemon-run task from its card
  registerDaemonStopHandlers(getMainWindow);

  // Project handlers
  registerProjectHandlers(getMainWindow);

  // Task handlers
  registerTaskHandlers(agentManager, getMainWindow);

  // Terminal and Claude profile handlers
  registerTerminalHandlers(terminalManager, getMainWindow);

  // Terminal worktree handlers (isolated development in worktrees)
  registerTerminalWorktreeIpcHandlers();

  // Agent event handlers (event forwarding from agent manager to renderer)
  registerAgenteventsHandlers(agentManager, getMainWindow);

  // Settings and dialog handlers
  registerSettingsHandlers(agentManager, getMainWindow);
  registerProviderAccountHandlers();

  // File explorer handlers
  registerFileHandlers();

  // Roadmap handlers
  registerRoadmapHandlers(agentManager, getMainWindow);

  // Context and memory handlers
  registerContextHandlers(getMainWindow);

  // Environment configuration handlers
  registerEnvHandlers(getMainWindow);

  // Linear integration handlers
  registerLinearHandlers(agentManager, getMainWindow);

  // Jira integration handlers
  registerJiraHandlers(agentManager, getMainWindow);

  // Azure Boards work item import handlers
  registerAzureBoardsHandlers(agentManager);

  // GitHub integration handlers
  registerGithubHandlers(agentManager, getMainWindow);

  // GitLab integration handlers
  registerGitlabHandlers(agentManager, getMainWindow);

  // Bitbucket integration handlers
  registerBitbucketHandlers(getMainWindow);

  // Azure DevOps integration handlers
  registerAzureDevOpsHandlers(getMainWindow);

  // Ideation handlers
  registerIdeationHandlers(agentManager, getMainWindow);

  // Changelog handlers
  registerChangelogHandlers(getMainWindow);

  // Insights handlers
  registerInsightsHandlers(getMainWindow);

  // Memory & infrastructure handlers (for LadybugDB)
  registerMemoryHandlers();

  // App auto-update handlers
  registerAppUpdateHandlers();

  // Debug handlers (logs, debug info, etc.)
  registerDebugHandlers();

  // Claude Code CLI handlers (version checking, installation)
  registerClaudeCodeHandlers();

  // Bash sandbox availability
  registerSandboxHandlers();

  // zeenha fork: read-only project readiness check
  registerReadinessHandlers();

  // MCP server health check handlers
  registerMcpHandlers();

  // API Profile handlers (custom Anthropic-compatible endpoints)
  registerProfileHandlers();

  // Screenshot capture handlers
  registerScreenshotHandlers();

  // Codex OAuth authentication handlers
  registerCodexAuthHandlers();

  // zeenha fork: recurring task schedules; the caller starts the returned service
  const scheduleService = registerScheduleHandlers(agentManager, getMainWindow);

  console.warn('[IPC] All handler modules registered successfully');
  return scheduleService;
}

// Re-export all individual registration functions for potential custom usage
export {
  registerProjectHandlers,
  registerTaskHandlers,
  registerTerminalHandlers,
  registerTerminalWorktreeIpcHandlers,
  registerAgenteventsHandlers,
  registerSettingsHandlers,
  registerProviderAccountHandlers,
  registerFileHandlers,
  registerRoadmapHandlers,
  registerContextHandlers,
  registerEnvHandlers,
  registerLinearHandlers,
  registerJiraHandlers,
  registerAzureBoardsHandlers,
  registerGithubHandlers,
  registerGitlabHandlers,
  registerBitbucketHandlers,
  registerAzureDevOpsHandlers,
  registerIdeationHandlers,
  registerChangelogHandlers,
  registerInsightsHandlers,
  registerMemoryHandlers,
  registerAppUpdateHandlers,
  registerDebugHandlers,
  registerClaudeCodeHandlers,
  registerSandboxHandlers,
  registerReadinessHandlers,
  registerMcpHandlers,
  registerProfileHandlers,
  registerScreenshotHandlers,
  registerCodexAuthHandlers,
  registerScheduleHandlers
};

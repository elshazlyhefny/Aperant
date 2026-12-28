import { createActor } from 'xstate';
import type { ActorRefFrom } from 'xstate';
import type { BrowserWindow } from 'electron';
import type { TaskEventPayload } from './agent/task-event-schema';
import type { Project, Task, TaskStatus, ReviewReason, ExecutionPhase } from '../shared/types';
import { taskMachine, XSTATE_TO_PHASE, mapStateToLegacy, type TaskEvent } from '../shared/state-machines';
import { IPC_CHANNELS } from '../shared/constants';
import { safeSendToRenderer } from './ipc-handlers/utils';
import { getPlanPath, persistPlanStatusAndReasonSync } from './ipc-handlers/task/plan-file-utils';
import { findTaskWorktree } from './worktree-paths';
import { getSpecsDir, AUTO_BUILD_PATHS } from '../shared/constants';
import { existsSync } from 'fs';
import path from 'path';
import { failedBeforeAnyWork } from '../shared/utils/task-failure';
import { statusAfterPullRequest } from '../shared/utils/pull-request-status';
import { readFailureReason, readSubtaskStatuses, taskHasCodeChanges, taskSpecDirs } from './task-failure-facts';

import { appLog } from './app-logger';
import { createDeliveryReceiptRecorder } from './delivery-receipts';
import { dispatchTaskOutcomeWebhook, mapOutcomeToWebhookEvent } from './task-webhook';
import { dispatchIssueOutcome } from './ipc-handlers/issue-writeback/issue-writeback';
type TaskActor = ActorRefFrom<typeof taskMachine>;
/** zeenha fork: reviewReason / failureReason let the queue see capacity stops (account_required, rate limits). */
type StatusListener = (
  taskId: string,
  status: TaskStatus,
  projectId?: string,
  reviewReason?: ReviewReason,
  failureReason?: string
) => void;

interface TaskContextEntry {
  task: Task;
  project: Project;
}

const TERMINAL_EVENTS = new Set<string>([
  'PHASE_ACCOUNT_UNAVAILABLE',
  'QA_PASSED',
  'PLANNING_COMPLETE',
  'PLANNING_FAILED',
  'CODING_FAILED',
  'QA_MAX_ITERATIONS',
  'QA_AGENT_ERROR',
  'ALL_SUBTASKS_DONE'
]);

export class TaskStateManager {
  private actors = new Map<string, TaskActor>();
  private lastSequenceByTask = new Map<string, number>();
  private lastStateByTask = new Map<string, string>();
  private taskContextById = new Map<string, TaskContextEntry>();
  private terminalEventSeen = new Set<string>();
  // zeenha fork: tasks inside startPRFollowUp(). The actor is rebuilt in
  // `pr_created` there, which looks like a fresh transition to the subscriber
  // but is not a newly opened PR, so the pr_opened webhook is skipped.
  private prFollowUpInProgress = new Set<string>();
  private getMainWindow: (() => BrowserWindow | null) | null = null;

  private statusListeners = new Set<StatusListener>();

  /**
   * zeenha fork: lets the main-process task queue react to every emitted status,
   * including when no window exists. Returns an unsubscribe function.
   */
  onStatusEmitted(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private notifyStatusListeners(
    taskId: string,
    status: TaskStatus,
    projectId?: string,
    reviewReason?: ReviewReason,
    failureReason?: string
  ): void {
    for (const listener of this.statusListeners) {
      try {
        listener(taskId, status, projectId, reviewReason, failureReason);
      } catch (error) {
        appLog.error('[TaskStateManager] Status listener failed:', error);
      }
    }
  }

  configure(getMainWindow: () => BrowserWindow | null): void {
    this.getMainWindow = getMainWindow;
  }

  handleTaskEvent(taskId: string, event: TaskEventPayload, task: Task, project: Project): boolean {
    const lastSeq = this.lastSequenceByTask.get(taskId);
    console.debug(`[TaskStateManager] handleTaskEvent: ${event.type} seq=${event.sequence}, lastSeq=${lastSeq}`);

    if (!this.isNewSequence(taskId, event.sequence)) {
      console.debug(`[TaskStateManager] Event ${event.type} DROPPED - sequence ${event.sequence} not newer than ${lastSeq}`);
      return false;
    }
    this.setTaskContext(taskId, task, project);
    this.lastSequenceByTask.set(taskId, event.sequence);

    if (TERMINAL_EVENTS.has(event.type)) {
      this.terminalEventSeen.add(taskId);
    }

    const actor = this.getOrCreateActor(taskId);
    const stateBefore = String(actor.getSnapshot().value);
    console.debug(`[TaskStateManager] Sending ${event.type} to actor in state: ${stateBefore}`);
    actor.send(event as TaskEvent);
    const stateAfter = String(actor.getSnapshot().value);
    console.debug(`[TaskStateManager] After ${event.type}: state ${stateBefore} -> ${stateAfter}`);
    return true;
  }

  handleProcessExited(
    taskId: string,
    exitCode: number | null,
    task?: Task,
    project?: Project
  ): void {
    if (task && project) {
      this.setTaskContext(taskId, task, project);
    }
    if (this.terminalEventSeen.has(taskId)) {
      return;
    }
    const actor = this.getOrCreateActor(taskId);
    // Only mark as unexpected if the process exited with a non-zero code.
    // A code-0 exit is normal (e.g., spec creation finished, plan created, waiting for review).
    // Sending unexpected:true for code-0 exits incorrectly transitions plan_review → error.
    const isUnexpected = exitCode !== 0;
    actor.send({
      type: 'PROCESS_EXITED',
      exitCode: exitCode ?? -1,
      unexpected: isUnexpected
    } satisfies TaskEvent);
  }

  handleUiEvent(taskId: string, event: TaskEvent, task: Task, project: Project): void {
    console.debug(`[TaskStateManager] handleUiEvent: ${event.type} for task ${taskId}`);
    this.setTaskContext(taskId, task, project);
    const actor = this.getOrCreateActor(taskId);
    const stateBefore = String(actor.getSnapshot().value);
    console.debug(`[TaskStateManager] Sending UI event ${event.type} to actor in state: ${stateBefore}`);
    actor.send(event);
    const stateAfter = String(actor.getSnapshot().value);
    console.debug(`[TaskStateManager] After UI event ${event.type}: state ${stateBefore} -> ${stateAfter}`);
  }

  handleManualStatusChange(taskId: string, status: TaskStatus, task: Task, project: Project): boolean {
    switch (status) {
      case 'done':
        this.handleUiEvent(taskId, { type: 'MARK_DONE' }, task, project);
        return true;
      case 'pr_created':
        this.handleUiEvent(
          taskId,
          { type: 'PR_CREATED', prUrl: task.metadata?.prUrl ?? '' },
          task,
          project
        );
        return true;
      case 'in_progress': {
        // Use XState as source of truth for determining correct event
        const currentState = this.getCurrentState(taskId);
        // zeenha fork: paused for an account before it had a plan, so it plans again (as in TASK_START).
        const restartsPlanning = task.status === 'human_review' && task.reviewReason === 'account_required' && task.subtasks.length === 0;
        if (restartsPlanning && (!currentState || currentState === 'human_review')) {
          this.handleUiEvent(taskId, { type: 'PLANNING_STARTED' }, task, project);
        } else if (currentState === 'plan_review') {
          this.handleUiEvent(taskId, { type: 'PLAN_APPROVED' }, task, project);
        } else if (currentState === 'human_review' || currentState === 'error') {
          this.handleUiEvent(taskId, { type: 'USER_RESUMED' }, task, project);
        } else if (!currentState && task.reviewReason === 'plan_review') {
          // Fallback: No actor exists (e.g., after app restart), use task data
          this.handleUiEvent(taskId, { type: 'PLAN_APPROVED' }, task, project);
        } else if (
          currentState === 'backlog' ||
          (!currentState && (task.status === 'queue' || task.status === 'backlog'))
        ) {
          // zeenha fork: a task that has not run yet starts in the machine's `backlog`
          // state, which ignores USER_RESUMED. The only status emitted was then
          // 'backlog', so the task queue saw a free slot after every promotion and
          // started every queued task at once. PLANNING_STARTED (what TASK_START
          // sends for a fresh start) moves it to in_progress immediately.
          this.handleUiEvent(taskId, { type: 'PLANNING_STARTED' }, task, project);
        } else {
          this.handleUiEvent(taskId, { type: 'USER_RESUMED' }, task, project);
        }
        return true;
      }
      case 'backlog': {
        // zeenha fork: a failed task (machine in `error`, or no actor yet and the
        // task shown as Failed) leaves `error` only on the dedicated event.
        const currentState = this.getCurrentState(taskId);
        const isFailed = currentState === 'error' || (!currentState && task.status === 'error');
        this.handleUiEvent(
          taskId,
          isFailed ? { type: 'USER_MOVED_TO_BACKLOG' } : { type: 'USER_STOPPED', hasPlan: false },
          task,
          project
        );
        return true;
      }
      case 'human_review':
        // Already in human_review (e.g., stage-only merge keeps task in review).
        // Emit status directly since there's no XState transition needed.
        this.emitStatus(taskId, 'human_review', task.reviewReason ?? 'completed', project.id);
        return true;
      default:
        return false;
    }
  }

  setLastSequence(taskId: string, sequence: number): void {
    this.lastSequenceByTask.set(taskId, sequence);
  }

  getLastSequence(taskId: string): number | undefined {
    return this.lastSequenceByTask.get(taskId);
  }

  /**
   * Get the current XState state for a task.
   * Returns undefined if no actor exists for the task.
   */
  getCurrentState(taskId: string): string | undefined {
    const actor = this.actors.get(taskId);
    if (!actor) {
      return undefined;
    }
    return String(actor.getSnapshot().value);
  }

  /**
   * Check if the task is currently in plan_review state.
   * Used by TASK_START to determine correct event to send.
   */
  isInPlanReview(taskId: string): boolean {
    return this.getCurrentState(taskId) === 'plan_review';
  }

  /**
   * Reset tracking state for a task that is about to be restarted.
   * Clears terminalEventSeen (so process exits aren't swallowed) and
   * lastSequenceByTask (so events from the new process aren't dropped
   * as duplicates). Does NOT stop or remove the XState actor, since
   * the caller may still need to send events to it.
   */
  prepareForRestart(taskId: string): void {
    this.terminalEventSeen.delete(taskId);
    this.lastSequenceByTask.delete(taskId);
  }

  /**
   * zeenha fork: begin a PR follow-up run. A task with a PR is `done` (final) or
   * `pr_created`; neither can re-enter coding on a fresh actor, so the actor is
   * rebuilt in `pr_created` and then sent PR_FOLLOWUP_STARTED (-> coding).
   */
  startPRFollowUp(taskId: string, task: Task, project: Project): void {
    this.clearTask(taskId);
    const asPrCreated: Task = { ...task, status: 'pr_created' };
    this.prFollowUpInProgress.add(taskId);
    try {
      this.handleUiEvent(taskId, { type: 'PR_CREATED', prUrl: task.metadata?.prUrl ?? '' }, asPrCreated, project);
      this.handleUiEvent(taskId, { type: 'PR_FOLLOWUP_STARTED' }, asPrCreated, project);
    } finally {
      this.prFollowUpInProgress.delete(taskId);
    }
  }

  /** zeenha fork: the follow-up was pushed to the same PR, so it is not announced as opened again. */
  finishPRFollowUp(taskId: string, task: Task, project: Project): void {
    this.prFollowUpInProgress.add(taskId);
    try {
      this.handleManualStatusChange(taskId, statusAfterPullRequest(task.metadata?.prUrl ?? ''), task, project);
    } finally {
      this.prFollowUpInProgress.delete(taskId);
    }
  }

  clearTask(taskId: string): void {
    this.lastSequenceByTask.delete(taskId);
    this.lastStateByTask.delete(taskId);
    this.terminalEventSeen.delete(taskId);
    this.taskContextById.delete(taskId);
    const actor = this.actors.get(taskId);
    if (actor) {
      actor.stop();
      this.actors.delete(taskId);
    }
  }

  /**
   * Clear all task state. Called by TASK_LIST handler when forceRefresh is true.
   * This ensures actors are recreated with fresh task data when the user
   * triggers a manual refresh from the UI.
   *
   * Note: lastSequenceByTask is preserved to prevent duplicate event processing
   * if backend events arrive during the refresh window. Sequence numbers are
   * specific to task execution sessions and should remain valid across UI refreshes.
   */
  clearAllTasks(): void {
    for (const [_taskId, actor] of this.actors) {
      actor.stop();
    }
    this.actors.clear();
    // Preserve lastSequenceByTask to prevent duplicate event processing during refresh
    // Only clear state that needs to be rebuilt from fresh task data
    this.lastStateByTask.clear();
    this.terminalEventSeen.clear();
    this.taskContextById.clear();
    appLog.info('[TaskStateManager] Cleared task actors and state for refresh (preserved sequence tracking)');
  }

  private setTaskContext(taskId: string, task: Task, project: Project): void {
    this.taskContextById.set(taskId, { task, project });
  }

  private getOrCreateActor(taskId: string): TaskActor {
    const existing = this.actors.get(taskId);
    if (existing) {
      console.debug(`[TaskStateManager] Using existing actor for ${taskId}, current state:`, String(existing.getSnapshot().value));
      return existing;
    }

    const contextEntry = this.taskContextById.get(taskId);
    const snapshot = contextEntry
      ? this.buildSnapshotFromTask(contextEntry.task)
      : undefined;

    if (contextEntry) {
      console.debug(`[TaskStateManager] Creating new actor for ${taskId} from task:`, {
        status: contextEntry.task.status,
        reviewReason: contextEntry.task.reviewReason,
        phase: contextEntry.task.executionProgress?.phase,
        initialState: snapshot ? String(snapshot.value) : 'default (backlog)'
      });
    } else {
      console.debug(`[TaskStateManager] Creating new actor for ${taskId} with default state (no context entry)`);
    }

    const actor = snapshot
      ? createActor(taskMachine, { snapshot })
      : createActor(taskMachine);
    // zeenha fork: actor.start() notifies the subscriber with the state the actor
    // was rebuilt in (from the saved task status, e.g. after an app restart). That
    // is not a transition, so it must not report an outcome: a restored
    // human_review / account_required used to send a stale "Paused" webhook (and
    // issue write-back) the moment the user resumed. Persistence and the renderer
    // event still run as before. A brand-new actor starts in backlog, which has
    // no outcome anyway.
    let restoredNotification = true;
    actor.subscribe((snapshot) => {
      const isRestoredState = restoredNotification;
      restoredNotification = false;
      const stateValue = String(snapshot.value);
      const lastState = this.lastStateByTask.get(taskId);

      console.debug(`[TaskStateManager] XState transition for ${taskId}:`, {
        from: lastState,
        to: stateValue,
        contextReviewReason: snapshot.context.reviewReason
      });

      if (lastState === stateValue) {
        return;
      }
      this.lastStateByTask.set(taskId, stateValue);

      const contextEntry = this.taskContextById.get(taskId);
      if (!contextEntry) {
        console.debug(`[TaskStateManager] No context for task ${taskId} during state transition to ${stateValue} - skipping emit (may occur after clearTask during event processing)`);
        return;
      }
      const { task, project } = contextEntry;
      // zeenha fork: an `error` state that did no work goes to the Failed column.
      const failure = stateValue === 'error'
        ? this.describeFailure(task, project, snapshot.context.error)
        : { failedBeforeWork: false, failureReason: snapshot.context.reviewReason === 'account_required' ? snapshot.context.error : undefined };
      const { status, reviewReason } = mapStateToLegacy(
        stateValue,
        snapshot.context.reviewReason,
        failure.failedBeforeWork
      );

      // Map XState state to execution phase for persistence
      const executionPhase = this.mapStateToExecutionPhase(stateValue);

      console.debug(`[TaskStateManager] Emitting status for ${taskId}:`, {
        status,
        reviewReason,
        xstateState: stateValue,
        executionPhase,
        projectId: project.id
      });

      this.persistStatus(task, project, status, reviewReason, stateValue, executionPhase, failure.failureReason);
      this.emitStatus(taskId, status, reviewReason, project.id, status === 'error' || reviewReason === 'account_required' ? failure.failureReason : undefined, isRestoredState);

      // zeenha fork: this subscriber is the single funnel for every task state
      // transition, so terminal outcomes (failed / ready for review / blocked)
      // are reported to the user's webhook from here (PR opened too). The
      // project's own webhook (read from its .auto-claude/.env, which agents
      // cannot read) overrides the app-wide one set in user settings. The same outcome is also
      // written back to the originating issue (user settings config only; only
      // that one issue is touched). Every issue-tracker write-back (GitHub,
      // GitLab, Linear, Jira) goes through dispatchIssueOutcome. A failure in
      // a dispatcher must not affect persistence, the renderer event or the
      // other dispatcher, hence the separate try/catch blocks. PR opened is
      // webhook-only: write-back ignores it.
      // PR opened: Create PR passes the task with its new prUrl, so the message has the link.
      const outcomeEvent = isRestoredState ? null : mapOutcomeToWebhookEvent(status, reviewReason);
      if (outcomeEvent) {
        // zeenha fork: worktree tasks write history at the registered project root too.
        const recorder = createDeliveryReceiptRecorder(project.path, task.specId);
        if (!(outcomeEvent === 'pr_opened' && this.prFollowUpInProgress.has(taskId))) {
          const warnWebhook = () => console.warn('[TaskStateManager] Webhook dispatch failed');
          try {
            const delivery = dispatchTaskOutcomeWebhook({
              status,
              reviewReason,
              projectName: project.name,
              taskTitle: task.title || task.specId,
              prUrl: task.metadata?.prUrl,
              project
            }, recorder);
            void Promise.resolve(delivery).catch(warnWebhook);
          } catch {
            warnWebhook();
          }
        }
        const warnWriteback = () => console.warn('[TaskStateManager] Issue write-back failed');
        try {
          const writeback = dispatchIssueOutcome({ task, project, event: outcomeEvent }, recorder);
          void Promise.resolve(writeback).catch(warnWriteback);
        } catch {
          warnWriteback();
        }
      }
    });

    actor.start();
    this.actors.set(taskId, actor);
    return actor;
  }

  /**
   * zeenha fork: facts for a task whose machine just entered `error`, read
   * fresh from both plans and the worktree (see shared/utils/task-failure).
   */
  private describeFailure(
    task: Task,
    project: Project,
    machineError: string | undefined
  ): { failedBeforeWork: boolean; failureReason: string | undefined } {
    const specDirs = taskSpecDirs(project.path, getSpecsDir(project.autoBuildPath), task.specId);
    const failedBeforeWork = failedBeforeAnyWork({
      xstateState: 'error',
      subtasks: [...(task.subtasks ?? []), ...readSubtaskStatuses(specDirs)],
      hasCodeChanges: taskHasCodeChanges(project.path, task.specId, {
        useWorktree: task.metadata?.useWorktree,
        fresh: true,
      }),
    });
    const failureReason = machineError?.trim() || readFailureReason(specDirs);
    return { failedBeforeWork, failureReason };
  }

  private persistStatus(
    task: Task,
    project: Project,
    status: TaskStatus,
    reviewReason?: ReviewReason,
    xstateState?: string,
    executionPhase?: string,
    failureReason?: string
  ): void {
    const mainPlanPath = getPlanPath(project, task);
    persistPlanStatusAndReasonSync(mainPlanPath, status, reviewReason, project.id, xstateState, executionPhase, failureReason);

    const worktreePath = findTaskWorktree(project.path, task.specId);
    if (!worktreePath) return;

    const specsBaseDir = getSpecsDir(project.autoBuildPath);
    const worktreePlanPath = path.join(
      worktreePath,
      specsBaseDir,
      task.specId,
      AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN
    );
    if (existsSync(worktreePlanPath)) {
      persistPlanStatusAndReasonSync(worktreePlanPath, status, reviewReason, project.id, xstateState, executionPhase, failureReason);
    }
  }

  /**
   * Map XState state to execution phase string
   */
  private mapStateToExecutionPhase(xstateState: string): ExecutionPhase {
    return XSTATE_TO_PHASE[xstateState] || 'idle';
  }

  private emitStatus(
    taskId: string,
    status: TaskStatus,
    reviewReason: ReviewReason | undefined,
    projectId?: string,
    failureReason?: string,
    // zeenha fork: the queue must not read the saved state of a task that is just being
    // resumed as news: an old account pause paused the whole queue again.
    restored = false
  ): void {
    if (!this.getMainWindow) {
      console.warn(`[TaskStateManager] emitStatus: No main window, cannot emit status ${status} for ${taskId}`);
      if (!restored) this.notifyStatusListeners(taskId, status, projectId, reviewReason, failureReason);
      return;
    }
    console.debug(`[TaskStateManager] emitStatus: Sending TASK_STATUS_CHANGE for ${taskId}:`, { status, reviewReason, projectId });
    safeSendToRenderer(
      this.getMainWindow,
      IPC_CHANNELS.TASK_STATUS_CHANGE,
      taskId,
      status,
      projectId,
      reviewReason,
      // zeenha fork: only a Failed task carries a reason (keeps the 4-argument event otherwise)
      ...(failureReason !== undefined ? [failureReason] : [])
    );
    if (!restored) this.notifyStatusListeners(taskId, status, projectId, reviewReason, failureReason);
  }

  private isNewSequence(taskId: string, sequence: number): boolean {
    const last = this.lastSequenceByTask.get(taskId);
    // Use >= to accept the first event when sequence equals last (e.g., both are 0)
    // This handles the case where we reload lastSequence from plan file and the next
    // event has the same sequence number (which shouldn't happen, but we should be lenient)
    return last === undefined || sequence >= last;
  }

  private buildSnapshotFromTask(task: Task) {
    const status = task.status;
    const reviewReason = task.reviewReason;
    const executionPhase = task.executionProgress?.phase;
    let stateValue: string;
    let contextReviewReason: ReviewReason | undefined;
    let contextError: string | undefined;

    switch (status) {
      case 'in_progress':
        // Use executionProgress.phase to determine if we're in planning or coding
        // This is important because both phases have status 'in_progress'
        if (executionPhase === 'planning') {
          stateValue = 'planning';
        } else if (executionPhase === 'qa_review') {
          stateValue = 'qa_review';
        } else if (executionPhase === 'qa_fixing') {
          stateValue = 'qa_fixing';
        } else {
          // Default to coding for 'coding', 'complete', or unknown phases
          stateValue = 'coding';
        }
        break;
      case 'ai_review':
        stateValue = 'qa_review';
        break;
      case 'human_review':
        stateValue = reviewReason === 'plan_review' ? 'plan_review' : 'human_review';
        contextReviewReason = reviewReason;
        break;
      case 'pr_created':
        stateValue = 'pr_created';
        break;
      case 'done':
        stateValue = 'done';
        break;
      case 'error':
        stateValue = 'error';
        contextReviewReason = reviewReason ?? 'errors';
        contextError = task.failureReason;
        break;
      default:
        stateValue = 'backlog';
        break;
    }

    return taskMachine.resolveState({
      value: stateValue,
      context: {
        reviewReason: contextReviewReason,
        error: contextError
      }
    });
  }
}

export const taskStateManager = new TaskStateManager();

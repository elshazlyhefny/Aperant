/**
 * zeenha fork: a task is Done, or gets a pull request, only when every subtask
 * is completed and QA approved it, unless the user accepts the gaps.
 *
 * Nothing checked this, so work landed half finished: task 222 was merged and
 * marked Done with 4 of its 5 subtasks pending and no QA review.
 *
 * The worktree's plan is the live one, and it goes away with the worktree. The
 * main copy never gets `qa_signoff`, so the outcome is kept in a small record
 * next to the main spec, for tasks marked Done after their worktree is gone.
 */
import { ipcMain } from 'electron';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import { AUTO_BUILD_PATHS, getSpecsDir, IPC_CHANNELS } from '../../../shared/constants';
import type { IPCResult, Project, Task, TaskCompletionGaps } from '../../../shared/types';
import { QASignoffSchema } from '../../ai/schema/qa-signoff';
import { appLog } from '../../app-logger';
import { writeFileAtomicSync } from '../../utils/atomic-file';
import { safeParseJson } from '../../utils/json-repair';
import { findTaskWorktree } from '../../worktree-paths';
import { findTaskAndProject } from './shared';

const RECORD_FILE = 'completion_check.json';

type CompletionRecord = { state: 'verified'; at: string } | { state: 'accepted'; key: string; at: string };
type Plan = { phases?: unknown; qa_signoff?: unknown };
type PlanSubtask = { id?: unknown; title?: unknown; description?: unknown; status?: unknown };

function readJson<T>(file: string): T | null {
  try {
    return safeParseJson<T>(readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

function subtasksOf(plan: Plan | null): PlanSubtask[] {
  const phases = Array.isArray(plan?.phases) ? plan.phases : [];
  return phases.flatMap((phase: { subtasks?: unknown } | null) => (Array.isArray(phase?.subtasks) ? phase.subtasks : []));
}

/** What is missing in this plan. Null when all subtasks are completed and QA approved. */
export function gapsInPlan(plan: Plan | null): TaskCompletionGaps | null {
  const subtasks = subtasksOf(plan);
  const unfinished = subtasks
    .filter((subtask) => subtask?.status !== 'completed')
    .map((subtask, index) => ({
      id: String(subtask?.id ?? index),
      title: String(subtask?.title || subtask?.description || subtask?.id || ''),
    }));
  const signoff = plan?.qa_signoff ? QASignoffSchema.safeParse(plan.qa_signoff) : null;
  const qa = !signoff?.success ? 'missing' : signoff.data.status === 'approved' ? 'approved' : 'not_approved';
  if (subtasks.length > 0 && unfinished.length === 0 && qa === 'approved') return null;
  return {
    key: JSON.stringify([subtasks.length, unfinished.map((subtask) => subtask.id).sort(), qa]),
    unfinishedSubtasks: unfinished,
    totalSubtasks: subtasks.length,
    qa,
  };
}

const mainSpecDir = (task: Task, project: Project): string =>
  path.join(project.path, getSpecsDir(project.autoBuildPath), task.specId);

/** The gaps that still need the user's approval, or null when the task may be completed. */
export function findCompletionGaps(task: Task, project: Project): TaskCompletionGaps | null {
  const specDir = mainSpecDir(task, project);
  const recordPath = path.join(specDir, RECORD_FILE);
  const record = readJson<CompletionRecord>(recordPath);
  const worktreePath = findTaskWorktree(project.path, task.specId);
  const worktreePlan = worktreePath &&
    readJson<Plan>(path.join(worktreePath, getSpecsDir(project.autoBuildPath), task.specId, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN));

  const gaps = gapsInPlan(worktreePlan || readJson<Plan>(path.join(specDir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN)));
  if (!gaps) {
    if (worktreePath && record?.state !== 'verified') writeRecord(recordPath, { state: 'verified', at: new Date().toISOString() });
    return null;
  }
  // With the worktree gone, the record is the only evidence left.
  if (!worktreePath && (record?.state === 'verified' || record?.state === 'accepted')) return null;
  if (record?.state === 'accepted' && record.key === gaps.key) return null;
  if (record) clearCompletionRecord(task, project); // the work changed since
  return gaps;
}

function writeRecord(file: string, record: CompletionRecord): boolean {
  try {
    writeFileAtomicSync(file, JSON.stringify(record, null, 2));
    return true;
  } catch (error) {
    appLog.warn(`[COMPLETION_GATE] Could not write ${file}:`, error);
    return false;
  }
}

/** The recorded outcome does not outlive the work it was about. */
export function clearCompletionRecord(task: Task, project: Project): void {
  rmSync(path.join(mainSpecDir(task, project), RECORD_FILE), { force: true });
}

/** The refusal for logs and error messages. */
export function describeCompletionGaps(gaps: TaskCompletionGaps): string {
  const missing = [
    gaps.totalSubtasks === 0 ? 'it has no completed plan' : '',
    gaps.unfinishedSubtasks.length > 0 ? `${gaps.unfinishedSubtasks.length} of ${gaps.totalSubtasks} subtasks are not completed` : '',
    gaps.qa === 'approved' ? '' : 'QA has not approved it',
  ].filter(Boolean);
  return `This task is not complete: ${missing.join(', and ')}. Open the task to finish it or to approve it as it is.`;
}

export function registerCompletionGateHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.TASK_CHECK_COMPLETION,
    async (_, taskId: string): Promise<IPCResult<TaskCompletionGaps | null>> => {
      const { task, project } = findTaskAndProject(taskId);
      if (!task || !project) return { success: false, error: 'Task not found' };
      return { success: true, data: findCompletionGaps(task, project) };
    },
  );

  // `key` names the gaps the user saw, so an approval never covers a gap that appeared later.
  ipcMain.handle(
    IPC_CHANNELS.TASK_ACCEPT_INCOMPLETE,
    async (_, taskId: string, key: string): Promise<IPCResult> => {
      const { task, project } = findTaskAndProject(taskId);
      if (!task || !project) return { success: false, error: 'Task not found' };
      const gaps = findCompletionGaps(task, project);
      if (!gaps) return { success: true };
      if (gaps.key !== key) return { success: false, error: 'The task changed. Check it again.' };
      appLog.info(`[COMPLETION_GATE] The user accepted ${task.specId} as it is: ${key}`);
      const saved = writeRecord(path.join(mainSpecDir(task, project), RECORD_FILE), { state: 'accepted', key, at: new Date().toISOString() });
      return saved ? { success: true } : { success: false, error: 'Could not save the approval' };
    },
  );
}

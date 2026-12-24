/**
 * zeenha fork: tasks that must land before a plan can be coded.
 *
 * A planner that found its work needed another, unmerged task could only say so
 * in prose. The build started anyway: every subtask was tried three times by a
 * coder that could do nothing but report the same blocker. The planner now lists
 * such tasks in the plan's `blocked_by`, and the build stops before coding while
 * one of them is not Done.
 */
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { isDependencyFinished } from '../../../shared/utils/task-dependencies';
import type { TaskStatus } from '../../../shared/types';
import { safeParseJson } from '../../utils/json-repair';

const PLAN_FILE = 'implementation_plan.json';

export interface PlanBlocker {
  /** Spec folder name, or its number as the planner wrote it. */
  specId: string;
  reason?: string;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

/** The plan's `blocked_by` entries. A badly written entry is skipped; it must not fail the plan. */
export function readPlanBlockers(plan: unknown): PlanBlocker[] {
  const raw = (plan as { blocked_by?: unknown } | null | undefined)?.blocked_by;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): PlanBlocker[] => {
    const specId = text(entry) ?? text((entry as { spec_id?: unknown } | null)?.spec_id);
    if (!specId) return [];
    const reason = text((entry as { reason?: unknown }).reason);
    return [{ specId, ...(reason ? { reason } : {}) }];
  });
}

async function readPlan(specDir: string): Promise<{ status?: TaskStatus; blocked_by?: unknown } | null> {
  try {
    return safeParseJson(await readFile(join(specDir, PLAN_FILE), 'utf-8'));
  } catch {
    return null;
  }
}

export async function readPlanBlockersFrom(specDir: string): Promise<PlanBlocker[]> {
  return readPlanBlockers(await readPlan(specDir));
}

/**
 * The blockers that are not Done yet, by the same rule as `taskDependencies`.
 * `mainSpecDir` is this task's folder in the main project: a task's status lives
 * there, not in another task's worktree. A blocker with no spec folder (deleted,
 * or a wrong name) cannot be checked and does not hold the task forever.
 */
export async function findOpenBlockers(specDir: string, mainSpecDir = specDir): Promise<PlanBlocker[]> {
  const blockers = await readPlanBlockersFrom(specDir);
  if (blockers.length === 0) return [];

  const specsDir = dirname(mainSpecDir);
  const folders = await readdir(specsDir).catch((): string[] => []);
  const open = new Map<string, PlanBlocker>();
  for (const blocker of blockers) {
    const folder = folders.find((f) => f === blocker.specId)
      ?? (/^\d+$/.test(blocker.specId) ? folders.find((f) => f.startsWith(`${blocker.specId}-`)) : undefined);
    if (!folder || folder === basename(mainSpecDir)) continue;
    const status = (await readPlan(join(specsDir, folder)))?.status;
    if (status && !isDependencyFinished({ status })) open.set(folder, { ...blocker, specId: folder });
  }
  return [...open.values()];
}

export function planBlockedMessage(blockers: readonly PlanBlocker[]): string {
  const list = blockers.map((b) => (b.reason ? `${b.specId} (${b.reason})` : b.specId)).join('; ');
  return `Coding was not started: the plan needs work that is not on the base branch yet, from ${list}. ` +
    'Merge it and mark that task Done, then start this task again.';
}

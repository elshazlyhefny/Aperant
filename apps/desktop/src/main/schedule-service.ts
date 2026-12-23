/**
 * zeenha fork: scheduler for recurring tasks. Runs in the main process (the
 * renderer queue may not be mounted). Every 30s it evaluates due schedules,
 * then starts schedule-owned queued tasks while the project is under its
 * parallel limit. Missed occurrences collapse to one catch-up task unless the
 * schedule opts to skip them. Dependencies are injected for testing.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { getSpecsDir } from '../shared/constants/config';
import { readRunMetrics } from './ai/logging/run-metrics';
import { findTaskWorktree } from './worktree-paths';
import type { Project, Task } from '../shared/types';
import type {
  RecurringSchedule,
  ScheduleCadence,
  ScheduleRunNowResult,
  ScheduleRunRecord,
  ScheduleTemplate,
} from '../shared/types/schedule';
import { advancePast, computeNextRun } from '../shared/utils/schedule-time';
import { findRunningOverlap } from '../shared/utils/file-overlap';
import { budgetTokens } from '../shared/utils/token-budget';
import type { ScheduleTrigger } from './schedule-occurrence';

/** Same default as the renderer queue (renderer/stores/task-store.ts). */
const DEFAULT_MAX_PARALLEL_TASKS = 3;
const TICK_INTERVAL_MS = 30_000;
const FIRST_TICK_DELAY_MS = 10_000;
/** A run later than this after its due time counts as a missed run (app was closed). */
export const MISSED_GRACE_MS = 5 * 60_000;

const FINISHED_STATUSES = new Set(['done', 'pr_created', 'error']);

type RunBookkeeping = Partial<Pick<RecurringSchedule, 'lastRunAt' | 'lastTaskId' | 'nextRunAt'>>;

export interface ScheduleServiceDeps {
  now(): number;
  listSchedules(): RecurringSchedule[];
  /** Apply a run patch to the current record under lock; false if the ID is gone. */
  updateSchedule(
    id: string,
    mutator: (current: Readonly<RecurringSchedule>) => RunBookkeeping & Pick<RecurringSchedule, 'history'>
  ): Promise<boolean>;
  getProject(projectId: string): Project | undefined;
  listTasks(projectId: string): Task[];
  /** Look up an automatic occurrence; taskId is the spec id. */
  findOccurrenceTask(
    projectId: string,
    scheduleId: string,
    scheduledFor: number
  ): { taskId: string; state: 'usable' | 'partial' } | undefined;
  /** Create a queued spec or reuse a committed automatic occurrence; returns its task id. */
  createTask(
    projectId: string,
    template: ScheduleTemplate,
    scheduleId: string,
    scheduledFor: number,
    trigger: ScheduleTrigger
  ): Promise<string>;
  startTask(taskId: string): Promise<void>;
  isRunning(taskId: string): boolean;
  notifyChanged(projectId: string): void;
  /** Budget tokens (see `budgetTokens()`) a task has used so far; 0 when unknown. Never throws. */
  readTaskTokens(projectId: string, specId: string): number;
  /** Stops a running task (execution-handlers stopTask; it emits USER_STOPPED itself). */
  stopTask(taskId: string): void;
  /** False while another process holds the project's queue lock; the run stays due. */
  canRun?(projectId: string): boolean;
}

function sumTokens(directory: string): number {
  // zeenha fork: same weighting as the in-task budget guard (cache reads at a tenth).
  return readRunMetrics(directory).reduce((sum, s) => sum + (s.tokens ? budgetTokens(s.tokens) : 0), 0);
}

/**
 * Real `readTaskTokens`: the larger of the main spec dir and the worktree spec
 * dir. In worktree mode each session is written to both, so adding them would
 * double count.
 */
export function readTaskTokensFromDisk(project: Project, specId: string): number {
  try {
    const specsRel = getSpecsDir(project.autoBuildPath);
    let best = sumTokens(path.join(project.path, specsRel, specId));
    const worktree = findTaskWorktree(project.path, specId);
    if (worktree) best = Math.max(best, sumTokens(path.join(worktree, specsRel, specId)));
    return best;
  } catch {
    return 0;
  }
}

export interface ScheduleService {
  start(): void;
  stop(): void;
  tick(): Promise<void>;
  onAgentExit(taskId: string): void;
  /** zeenha fork: manual run; leaves nextRunAt and enabled untouched. */
  runNow(scheduleId: string): Promise<ScheduleRunNowResult>;
}

function record(kind: ScheduleRunRecord['kind'], at: number, extra: Partial<ScheduleRunRecord> = {}): ScheduleRunRecord {
  return { id: randomUUID(), at, kind, acknowledged: false, ...extra };
}

export function describeMissedRunPolicy(schedule: RecurringSchedule): 'catch up' | 'skip' {
  return schedule.missedRunPolicy === 'skip' ? 'skip' : 'catch up';
}

/** zeenha fork: format schedule history for the headless daemon log. */
export function describeScheduleRecord(schedule: RecurringSchedule, entry: ScheduleRunRecord): string {
  const prefix = `Schedule "${schedule.name}":`;
  const manual = entry.detail === 'manual' ? ' (manual)' : '';
  const count = entry.missedCount ?? 1;
  const missed = `missed ${count} ${count === 1 ? 'run' : 'runs'}`;
  switch (entry.kind) {
    case 'started':
      return `${prefix} created task ${entry.taskId}${entry.detail === 'recovered' ? ' (recovered)' : manual}`;
    case 'missed':
      return `${prefix} ${missed}, created one catch-up task`;
    case 'skipped_missed': {
      const next = schedule.nextRunAt === null ? '' : `; next run ${new Date(schedule.nextRunAt).toISOString()}`;
      return `${prefix} ${missed}, skipped (missed runs: skip)${next}`;
    }
    case 'skipped_unfinished':
      return `${prefix} skipped, previous task ${entry.taskId} is unfinished${manual}`;
    case 'budget_exceeded':
      return `${prefix} token budget exceeded by task ${entry.taskId} (${entry.detail})`;
    case 'failed':
      return `${prefix} failed to create a task: ${entry.detail}`;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameCadence(a: ScheduleCadence, b: ScheduleCadence): boolean {
  switch (a.kind) {
    case 'interval':
      return b.kind === 'interval' && a.everyMinutes === b.everyMinutes;
    case 'daily':
      return b.kind === 'daily' && a.time === b.time;
    case 'weekly': {
      if (b.kind !== 'weekly' || a.time !== b.time || !Array.isArray(b.days)) return false;
      const days = new Set(b.days);
      return new Set(a.days).size === days.size && a.days.every((day) => days.has(day));
    }
  }
}

export function createScheduleService(deps: ScheduleServiceDeps): ScheduleService {
  let timer: ReturnType<typeof setInterval> | null = null;
  let firstTimer: ReturnType<typeof setTimeout> | null = null;
  let ticking = false;
  let rerun = false;
  const starting = new Set<string>();
  const budgetStopped = new Set<string>();
  /** Schedule ids with a manual run in progress; processSchedule skips them. */
  const inFlight = new Set<string>();

  function readSchedule(id: string): RecurringSchedule | undefined {
    try {
      return deps.listSchedules().find((s) => s.id === id);
    } catch {
      return undefined;
    }
  }

  function allowed(projectId: string): boolean {
    try {
      return deps.canRun ? deps.canRun(projectId) : true;
    } catch {
      return true;
    }
  }

  function isUnfinished(projectId: string, taskId: string | undefined): boolean {
    if (!taskId) return false;
    const task = deps.listTasks(projectId).find((t) => t.id === taskId);
    if (!task) return false;
    if (task.metadata?.archivedAt) return false;
    return !FINISHED_STATUSES.has(task.status);
  }

  function appendRunRecords(
    id: string,
    records: ScheduleRunRecord[],
    bookkeeping?: (current: Readonly<RecurringSchedule>) => RunBookkeeping
  ): Promise<boolean> {
    return appendRunRecordsWith(id, () => records, bookkeeping);
  }

  function appendRunRecordsWith(
    id: string,
    buildRecords: (current: Readonly<RecurringSchedule>) => ScheduleRunRecord[],
    bookkeeping?: (current: Readonly<RecurringSchedule>) => RunBookkeeping
  ): Promise<boolean> {
    return deps.updateSchedule(id, (current) => ({
      ...bookkeeping?.(current),
      history: [...current.history, ...buildRecords(current)],
    }));
  }

  async function processSchedule(schedule: RecurringSchedule, project: Project, now: number): Promise<boolean> {
    if (inFlight.has(schedule.id)) return false;
    if (!allowed(project.id)) return false;
    if (!schedule.enabled || schedule.nextRunAt === null || schedule.nextRunAt > now) return false;
    inFlight.add(schedule.id);
    try {
      return await processDue(schedule, schedule.nextRunAt, project, now);
    } finally {
      inFlight.delete(schedule.id);
    }
  }

  async function processDue(
    schedule: RecurringSchedule,
    firstDue: number,
    project: Project,
    now: number
  ): Promise<boolean> {
    const { dueCount, nextRunAt } = advancePast(schedule.cadence, firstDue, now);
    if (dueCount === 0) return false;

    // zeenha fork: adopt committed tasks before policy can skip or duplicate the dispatch.
    let found: ReturnType<ScheduleServiceDeps['findOccurrenceTask']>;
    try {
      found = deps.findOccurrenceTask(project.id, schedule.id, firstDue);
    } catch {
      // Automatic creation checks the occurrence again under the spec-numbering lock.
      found = undefined;
    }

    // Only advance the occurrence we processed, not a concurrent reschedule.
    const advanceIfCurrent = (current: Readonly<RecurringSchedule>): RunBookkeeping =>
      current.enabled && current.nextRunAt === firstDue && sameCadence(schedule.cadence, current.cadence)
        ? { nextRunAt }
        : {};

    if (found?.state === 'usable') {
      const { taskId } = found;
      return appendRunRecordsWith(
        schedule.id,
        (current) =>
          current.history.some((r) => r.kind === 'started' && r.taskId === taskId)
            ? []
            : [record('started', now, { taskId, detail: 'recovered' })],
        (current) => ({ lastRunAt: now, lastTaskId: taskId, ...advanceIfCurrent(current) })
      );
    }

    const records: ScheduleRunRecord[] = [];
    let taskId: string | undefined;
    if (isUnfinished(project.id, schedule.lastTaskId)) {
      records.push(record('skipped_unfinished', now, { taskId: schedule.lastTaskId, detail: `${dueCount} due` }));
    } else {
      const missedWindow =
        dueCount > 1 || now - firstDue > MISSED_GRACE_MS
          ? { missedCount: dueCount, missedFrom: firstDue, missedTo: lastDue(schedule, firstDue, now, dueCount) }
          : undefined;
      if (missedWindow && schedule.missedRunPolicy === 'skip') {
        records.push(record('skipped_missed', now, missedWindow));
      } else {
        if (missedWindow) records.push(record('missed', now, missedWindow));
        try {
          taskId = await deps.createTask(project.id, schedule.template, schedule.id, firstDue, 'auto');
        } catch (error) {
          records.push(record('failed', now, { detail: errorMessage(error) }));
        }
        if (taskId !== undefined) records.push(record('started', now, { taskId }));
      }
    }

    return appendRunRecords(schedule.id, records, (current) => ({
      ...(taskId !== undefined ? { lastRunAt: now, lastTaskId: taskId } : {}),
      ...advanceIfCurrent(current),
    }));
  }

  /** The last occurrence at or before `now`. */
  function lastDue(schedule: RecurringSchedule, firstDue: number, now: number, dueCount: number): number {
    if (schedule.cadence.kind === 'interval') {
      return firstDue + (dueCount - 1) * schedule.cadence.everyMinutes * 60_000;
    }
    let at = firstDue;
    for (let i = 1; i < dueCount; i++) {
      const following = computeNextRun(schedule.cadence, at);
      if (following > now) break;
      at = following;
    }
    return at;
  }

  async function promote(projectIds: Set<string>): Promise<void> {
    for (const projectId of projectIds) {
      try {
        const project = deps.getProject(projectId);
        if (!project || !allowed(projectId)) continue;
        const tasks = deps.listTasks(projectId).filter((t) => !t.metadata?.archivedAt);
        const running = tasks.filter((t) => t.status === 'in_progress' || deps.isRunning(t.id) || starting.has(t.id));
        const limit = project.settings?.maxParallelTasks ?? DEFAULT_MAX_PARALLEL_TASKS;
        const queued = tasks
          .filter((t) => t.status === 'queue' && t.metadata?.scheduleId && !starting.has(t.id) && !deps.isRunning(t.id))
          .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
        for (const task of queued) {
          if (running.length >= limit) break;
          // zeenha fork: same rule as the queue; the next tick tries again
          if (findRunningOverlap(task, running)) continue;
          starting.add(task.id);
          try {
            await deps.startTask(task.id);
            running.push(task);
          } catch {
            // Stays queued; retried on the next tick
          } finally {
            starting.delete(task.id);
          }
        }
      } catch {
        // One project failing must not stop the others
      }
    }
  }

  /**
   * Stops scheduled tasks that reached their token budget. Usage is appended to
   * run_metrics.json only when an agent session ends, so the ceiling is enforced
   * between sessions, not mid-session.
   */
  async function enforceBudgets(projectIds: Set<string>): Promise<void> {
    let schedules: RecurringSchedule[];
    try {
      schedules = deps.listSchedules();
    } catch {
      return;
    }
    const stops: { projectId: string; report?: { scheduleId: string; entry: ScheduleRunRecord } }[] = [];
    // Decide stops without yielding so task statuses and usage are checked in the same turn.
    for (const projectId of projectIds) {
      try {
        if (!allowed(projectId)) continue;
        for (const task of deps.listTasks(projectId)) {
          const scheduleId = task.metadata?.scheduleId;
          if (!scheduleId || budgetStopped.has(task.id) || task.metadata?.archivedAt) continue;
          if (FINISHED_STATUSES.has(task.status)) continue;
          if (!(task.status === 'in_progress' || deps.isRunning(task.id))) continue;
          const schedule = schedules.find((s) => s.id === scheduleId);
          const budget = task.metadata?.tokenBudget ?? schedule?.template.tokenBudget;
          if (!budget || budget <= 0) continue;
          let used = 0;
          try {
            used = deps.readTaskTokens(projectId, task.specId);
          } catch {
            used = 0;
          }
          if (used < budget) continue;
          budgetStopped.add(task.id);
          try {
            deps.stopTask(task.id);
          } catch {
            // Still record below; the task is not retried
          }
          stops.push({
            projectId,
            // Only report to schedules in the daemon's filtered list.
            report: schedule && {
              scheduleId: schedule.id,
              entry: record('budget_exceeded', deps.now(), { taskId: task.id, detail: `${used}/${budget}` }),
            },
          });
        }
      } catch {
        // One project failing must not stop the others
      }
    }

    for (const { projectId, report } of stops) {
      try {
        if (report) await appendRunRecords(report.scheduleId, [report.entry]);
        deps.notifyChanged(projectId);
      } catch {
        // One failed report or notification must not block the others
      }
    }
  }

  function scheduledProjectIds(): Set<string> {
    const ids = new Set<string>();
    try {
      for (const s of deps.listSchedules()) ids.add(s.projectId);
    } catch {
      // ignore
    }
    return ids;
  }

  async function tick(): Promise<void> {
    if (ticking) {
      rerun = true;
      return;
    }
    ticking = true;
    try {
      const now = deps.now();
      const changed = new Set<string>();
      let schedules: RecurringSchedule[] = [];
      try {
        schedules = deps.listSchedules();
      } catch {
        return;
      }
      for (const entry of schedules) {
        try {
          // zeenha fork: re-read each schedule, because an earlier schedule's task
          // creation can take long enough for this one to be paused, edited or deleted.
          const schedule = readSchedule(entry.id);
          if (!schedule) continue;
          const project = deps.getProject(schedule.projectId);
          if (!project) continue;
          if (await processSchedule(schedule, project, now)) changed.add(project.id);
        } catch {
          // Isolated: one broken schedule never blocks the rest
        }
      }
      await promote(scheduledProjectIds());
      await enforceBudgets(scheduledProjectIds());
      for (const projectId of changed) {
        try {
          deps.notifyChanged(projectId);
        } catch {
          // ignore
        }
      }
    } catch {
      // never throws
    } finally {
      ticking = false;
      if (rerun) {
        rerun = false;
        void tick();
      }
    }
  }

  async function runNow(scheduleId: string): Promise<ScheduleRunNowResult> {
    const schedule = readSchedule(scheduleId);
    if (!schedule) return { started: false, reason: 'not_found' };
    const project = deps.getProject(schedule.projectId);
    if (!project) return { started: false, reason: 'not_found' };
    if (inFlight.has(schedule.id)) return { started: false, reason: 'unfinished' };
    if (!allowed(project.id)) return { started: false, reason: 'locked' };

    inFlight.add(schedule.id);
    let result: ScheduleRunNowResult;
    try {
      const now = deps.now();
      let entry: ScheduleRunRecord;
      if (isUnfinished(project.id, schedule.lastTaskId)) {
        entry = record('skipped_unfinished', now, { taskId: schedule.lastTaskId, detail: 'manual' });
        result = { started: false, reason: 'unfinished', taskId: schedule.lastTaskId };
      } else {
        try {
          const taskId = await deps.createTask(project.id, schedule.template, schedule.id, now, 'manual');
          entry = record('started', now, { taskId, detail: 'manual' });
          result = { started: true, taskId };
        } catch (error) {
          entry = record('failed', now, { detail: errorMessage(error) });
          result = { started: false };
        }
      }
      const updated = await appendRunRecords(schedule.id, [entry], () =>
        result.started ? { lastRunAt: now, lastTaskId: result.taskId } : {}
      );
      if (updated) deps.notifyChanged(project.id);
    } finally {
      inFlight.delete(schedule.id);
    }
    await tick();
    return result;
  }

  return {
    runNow,
    start() {
      if (timer) return;
      firstTimer = setTimeout(() => void tick(), FIRST_TICK_DELAY_MS);
      firstTimer.unref?.();
      timer = setInterval(() => void tick(), TICK_INTERVAL_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      if (firstTimer) clearTimeout(firstTimer);
      timer = null;
      firstTimer = null;
    },
    tick,
    onAgentExit(_taskId: string) {
      void (async () => {
        if (ticking) {
          rerun = true;
          return;
        }
        await promote(scheduledProjectIds());
        await enforceBudgets(scheduledProjectIds());
      })();
    },
  };
}

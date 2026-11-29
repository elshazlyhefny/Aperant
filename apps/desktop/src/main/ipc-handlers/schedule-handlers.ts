/**
 * zeenha fork: IPC handlers for recurring task schedules. They validate input,
 * persist through schedule-store and build the real ScheduleService that the
 * app starts at launch.
 */
import { randomUUID } from 'node:crypto';
import { ipcMain, type BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants';
import type { IPCResult } from '../../shared/types';
import type { RecurringSchedule, ScheduleInput, ScheduleRunNowResult } from '../../shared/types/schedule';
import { computeNextRun, validateCadence } from '../../shared/utils/schedule-time';
import type { AgentManager } from '../agent/agent-manager';
import { ensureQueueLock } from '../desktop-queue-lock';
import { projectStore } from '../project-store';
import { findOccurrenceSpec } from '../schedule-occurrence';
import { createScheduleService, readTaskTokensFromDisk, type ScheduleService } from '../schedule-service';
import * as scheduleStore from '../schedule-store';
import { createTaskSpec } from './task/create-task';
import { applyTaskStatusUpdate, stopTask } from './task/execution-handlers';

function fail<T = never>(error: unknown): IPCResult<T> {
  return { success: false, error: error instanceof Error ? error.message : String(error) };
}

// zeenha fork: the renderer scopes schedules by project, but a call that names
// only an ID could change another project's schedule. Every by-ID handler takes
// the caller's project and runs this check under the store lock, so the check
// and the write see the same record.
const WRONG_PROJECT = 'Schedule belongs to a different project';

function assertProject(current: Readonly<RecurringSchedule>, projectId: string): void {
  if (current.projectId !== projectId) throw new Error(WRONG_PROJECT);
}

/** Returns an error message, or null when the input is valid. */
function validateInput(input: ScheduleInput): string | null {
  if (!input || typeof input !== 'object') return 'Invalid schedule';
  if (typeof input.name !== 'string' || !input.name.trim()) return 'Name is required';
  const template = input.template;
  if (!template || typeof template !== 'object') return 'Task template is required';
  if (typeof template.title !== 'string' || !template.title.trim()) return 'Task title is required';
  if (typeof template.description !== 'string' || !template.description.trim()) return 'Task description is required';
  if (!Number.isInteger(template.tokenBudget) || template.tokenBudget <= 0) {
    return 'Token budget must be a positive whole number';
  }
  if (!input.cadence || typeof input.cadence !== 'object') return 'Cadence is required';
  const cadence = validateCadence(input.cadence);
  if (!cadence.ok) return cadence.reason;
  const { missedRunPolicy } = input;
  if (missedRunPolicy !== undefined && missedRunPolicy !== 'catch_up' && missedRunPolicy !== 'skip') {
    return 'Missed-run policy must be catch_up or skip';
  }
  return null;
}

export function registerScheduleHandlers(
  agentManager: AgentManager,
  getMainWindow: () => BrowserWindow | null
): ScheduleService {
  const notifyChanged = (projectId: string): void => {
    try {
      const win = getMainWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.SCHEDULE_CHANGED, { projectId });
      }
    } catch {
      // The window may be closing
    }
  };

  const service = createScheduleService({
    now: () => Date.now(),
    listSchedules: () => scheduleStore.listSchedules(),
    updateSchedule: async (id, mutator) => (await scheduleStore.updateSchedule(id, mutator)) !== undefined,
    getProject: (projectId) => projectStore.getProject(projectId),
    listTasks: (projectId) => projectStore.getTasks(projectId),
    // zeenha fork: bypass the task cache for recovery after another process wrote the spec.
    findOccurrenceTask: (projectId, scheduleId, scheduledFor) => {
      const project = projectStore.getProject(projectId);
      if (!project) return undefined;
      const found = findOccurrenceSpec(project, { scheduleId, scheduledFor });
      if (!found) return undefined;
      projectStore.invalidateTasksCache(projectId);
      return { taskId: found.specId, state: found.state };
    },
    createTask: async (projectId, template, scheduleId, scheduledFor, trigger) => {
      const created = await createTaskSpec(projectId, template.title, template.description, {
        sourceType: 'schedule',
        scheduleId,
        scheduledFor,
        tokenBudget: template.tokenBudget,
        ...(template.category ? { category: template.category } : {}),
        ...(template.model ? { model: template.model } : {}),
        ...(template.thinkingLevel ? { thinkingLevel: template.thinkingLevel } : {}),
      }, { scheduleOccurrence: { trigger, scheduleId, scheduledFor } });
      if (!created.success || !created.data) throw new Error(created.error ?? 'Failed to create task');
      const { id } = created.data;
      // zeenha fork: the plan is already queued. Notify best-effort, and never
      // reset a reused task to queue since that can kill a running agent.
      try {
        projectStore.invalidateTasksCache(projectId);
        if (created.outcome !== 'reused') {
          await applyTaskStatusUpdate(agentManager, getMainWindow, id, 'queue');
        }
      } catch {
        // A notification failure cannot undo the committed dispatch.
      }
      return id;
    },
    startTask: async (taskId) => {
      const result = await applyTaskStatusUpdate(agentManager, getMainWindow, taskId, 'in_progress');
      if (!result.success) throw new Error(result.error ?? 'Failed to start task');
    },
    isRunning: (taskId) => agentManager.isRunning(taskId),
    notifyChanged,
    readTaskTokens: (projectId, specId) => {
      const project = projectStore.getProject(projectId);
      return project ? readTaskTokensFromDisk(project, specId) : 0;
    },
    stopTask: (taskId) => stopTask(agentManager, taskId),
    canRun: (projectId) => {
      const project = projectStore.getProject(projectId);
      return project ? ensureQueueLock(project).ok : true;
    },
  });

  ipcMain.handle(
    IPC_CHANNELS.SCHEDULE_LIST,
    async (_event, projectId: string): Promise<IPCResult<RecurringSchedule[]>> => {
      try {
        // Schedules of a removed project are dropped from the list
        if (!projectStore.getProject(projectId)) return { success: true, data: [] };
        return { success: true, data: scheduleStore.listSchedules(projectId) };
      } catch (error) {
        return fail(error);
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SCHEDULE_CREATE,
    async (_event, projectId: string, input: ScheduleInput): Promise<IPCResult<RecurringSchedule>> => {
      try {
        if (!projectStore.getProject(projectId)) return { success: false, error: 'Project not found' };
        const invalid = validateInput(input);
        if (invalid) return { success: false, error: invalid };
        const now = Date.now();
        const enabled = input.enabled !== false;
        const schedule: RecurringSchedule = {
          id: randomUUID(),
          projectId,
          name: input.name.trim(),
          enabled,
          cadence: input.cadence,
          template: { ...input.template, title: input.template.title.trim() },
          ...(input.missedRunPolicy ? { missedRunPolicy: input.missedRunPolicy } : {}),
          createdAt: now,
          updatedAt: now,
          nextRunAt: enabled ? computeNextRun(input.cadence, now) : null,
          history: [],
        };
        const saved = await scheduleStore.insertSchedule(schedule);
        notifyChanged(saved.projectId);
        return { success: true, data: saved };
      } catch (error) {
        return fail(error);
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SCHEDULE_UPDATE,
    async (_event, projectId: string, id: string, input: ScheduleInput): Promise<IPCResult<RecurringSchedule>> => {
      try {
        const saved = await scheduleStore.updateSchedule(id, (current) => {
          assertProject(current, projectId);
          const invalid = validateInput(input);
          if (invalid) throw new Error(invalid);
          const now = Date.now();
          return {
            name: input.name.trim(),
            cadence: input.cadence,
            template: { ...input.template, title: input.template.title.trim() },
            // zeenha fork: Older clients omit the policy, so preserve the stored choice.
            ...(input.missedRunPolicy ? { missedRunPolicy: input.missedRunPolicy } : {}),
            updatedAt: now,
            nextRunAt: current.enabled ? computeNextRun(input.cadence, now) : null,
          };
        });
        if (!saved) return { success: false, error: 'Schedule not found' };
        notifyChanged(saved.projectId);
        return { success: true, data: saved };
      } catch (error) {
        return fail(error);
      }
    }
  );

  ipcMain.handle(IPC_CHANNELS.SCHEDULE_DELETE, async (_event, projectId: string, id: string): Promise<IPCResult> => {
    try {
      // Only the schedule is removed; tasks it already created are untouched
      const removed = await scheduleStore.deleteSchedule(id, (current) => assertProject(current, projectId));
      if (!removed) return { success: false, error: 'Schedule not found' };
      notifyChanged(removed.projectId);
      return { success: true };
    } catch (error) {
      return fail(error);
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.SCHEDULE_SET_ENABLED,
    async (_event, projectId: string, id: string, enabled: boolean): Promise<IPCResult<RecurringSchedule>> => {
      try {
        const saved = await scheduleStore.updateSchedule(id, (current) => {
          assertProject(current, projectId);
          // Pausing clears nextRunAt; resuming counts from now so the paused
          // period is never reported as missed.
          const now = Date.now();
          return {
            enabled,
            updatedAt: now,
            nextRunAt: enabled ? computeNextRun(current.cadence, now) : null,
          };
        });
        if (!saved) return { success: false, error: 'Schedule not found' };
        notifyChanged(saved.projectId);
        return { success: true, data: saved };
      } catch (error) {
        return fail(error);
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SCHEDULE_ACK_REPORTS,
    async (
      _event,
      projectId: string,
      scheduleId: string,
      recordIds?: string[]
    ): Promise<IPCResult<RecurringSchedule>> => {
      try {
        const saved = await scheduleStore.updateSchedule(scheduleId, (current) => {
          assertProject(current, projectId);
          const ids = recordIds ? new Set(recordIds) : null;
          return {
            history: current.history.map((r) => (!ids || ids.has(r.id) ? { ...r, acknowledged: true } : r)),
          };
        });
        if (!saved) return { success: false, error: 'Schedule not found' };
        notifyChanged(saved.projectId);
        return { success: true, data: saved };
      } catch (error) {
        return fail(error);
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SCHEDULE_RUN_NOW,
    async (_event, projectId: string, id: string): Promise<IPCResult<ScheduleRunNowResult>> => {
      try {
        if (typeof id !== 'string' || !id) return { success: false, error: 'Schedule not found' };
        const existing = scheduleStore.getSchedule(id);
        if (!existing) return { success: false, error: 'Schedule not found' };
        // A schedule's projectId never changes (it is not a mutable field) and
        // IDs are never reused, so this pre-read check stays valid for the run.
        if (existing.projectId !== projectId) return { success: false, error: WRONG_PROJECT };
        // The service saves the schedule and notifies the renderer itself
        const result = await service.runNow(id);
        if (result.reason === 'not_found') return { success: false, error: 'Schedule not found' };
        return { success: true, data: result };
      } catch (error) {
        return fail(error);
      }
    }
  );

  return service;
}

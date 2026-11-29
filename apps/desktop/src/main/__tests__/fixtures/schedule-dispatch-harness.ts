// zeenha fork: run one real file-backed dispatch in a process the test can kill.
import { DEFAULT_PROJECT_SETTINGS } from '../../../shared/constants/config';
import type { Project, Task, TaskMetadata } from '../../../shared/types';
import type { RecurringSchedule } from '../../../shared/types/schedule';
import { AUTO_BUILD_PATH } from '../../headless/shared';
import { createScheduledTaskSpec, listHeadlessTasks } from '../../headless/task-store';
import { createScheduleFileStore } from '../../schedule-file-store';
import { buildQueuedPlan, createScheduledOccurrenceSpec, findOccurrenceSpec, type OccurrenceFaultPoint } from '../../schedule-occurrence';
import { createScheduleService } from '../../schedule-service';
import { acquireProjectQueueLock, type QueueLockKind } from '../../utils/project-queue-lock';

export interface HarnessArgs {
  role: QueueLockKind;
  projectDir: string;
  schedulesPath: string;
  now: number;
  fault?: OccurrenceFaultPoint;
}

export interface HarnessResult {
  tasks: Task[];
  schedules: RecurringSchedule[];
}

async function main({ role, projectDir, schedulesPath, now, fault }: HarnessArgs): Promise<void> {
  // The fake clock only drives due dates. Takeover must use the real dead-PID rule.
  const acquired = acquireProjectQueueLock(projectDir, role);
  if (!acquired.ok) {
    process.stderr.write(`Could not acquire the project queue lock: ${JSON.stringify(acquired.holder)}\n`);
    process.exitCode = 3;
    return;
  }

  try {
    const project: Project = {
      id: `${role}:${projectDir}`,
      name: 'Crash test project',
      path: projectDir,
      autoBuildPath: AUTO_BUILD_PATH,
      settings: { ...DEFAULT_PROJECT_SETTINGS },
      createdAt: new Date(now),
      updatedAt: new Date(now),
    };
    const store = createScheduleFileStore(schedulesPath);
    const onFaultPoint = (point: OccurrenceFaultPoint) => {
      if (point === fault) process.kill(process.pid, 'SIGKILL');
    };
    const service = createScheduleService({
      now: () => now,
      listSchedules: () => store.listSchedules().map((schedule) => ({ ...schedule, projectId: project.id })),
      updateSchedule: async (id, mutator) => (await store.updateSchedule(id, mutator)) !== undefined,
      getProject: (id) => (id === project.id ? project : undefined),
      listTasks: () => listHeadlessTasks(project),
      findOccurrenceTask: (_projectId, scheduleId, scheduledFor) => {
        const found = findOccurrenceSpec(project, { scheduleId, scheduledFor });
        return found && { taskId: found.specId, state: found.state };
      },
      createTask: async (_projectId, template, scheduleId, scheduledFor, trigger) => {
        if (role === 'daemon') {
          const { task } = await createScheduledTaskSpec(project, template, scheduleId, scheduledFor, undefined, {
            trigger,
            onFaultPoint,
          });
          return task.id;
        }

        // Desktop's createTaskSpec depends on Electron. Write its scheduled spec format
        // through the shared creator rather than loading Electron into a Node subprocess.
        const { title, description, category, model, thinkingLevel, tokenBudget } = template;
        const metadata: TaskMetadata = {
          sourceType: 'schedule', scheduleId, scheduledFor, scheduleTrigger: trigger,
          category, model, thinkingLevel, tokenBudget,
        };
        const { specId } = await createScheduledOccurrenceSpec(project, title, () => ({
          metadata: { ...metadata },
          requirements: { task_description: description, workflow_type: category || 'feature' },
          plan: buildQueuedPlan(title, description, new Date().toISOString()),
        }), {
          occurrence: trigger === 'auto' ? { scheduleId, scheduledFor } : undefined,
          onFaultPoint,
        });
        return specId;
      },
      startTask: async () => undefined, // Leave queued specs untouched.
      isRunning: () => false,
      canRun: () => true,
      readTaskTokens: () => 0,
      stopTask: () => undefined,
      notifyChanged: () => undefined,
    });

    await service.tick();
    const summary: HarnessResult = { tasks: listHeadlessTasks(project), schedules: store.listSchedules() };
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } finally {
    acquired.lock.release();
  }
}

void Promise.resolve()
  .then(() => main(JSON.parse(process.argv[2]) as HarnessArgs))
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });

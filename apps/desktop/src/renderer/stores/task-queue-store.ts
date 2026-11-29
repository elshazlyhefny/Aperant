import { create } from 'zustand';
import type {
  QueueDiagnosticsUnavailableDetail,
  QueuedTaskDiagnostic,
  QueueWaitDiagnosticsResult,
  TaskQueueState,
} from '../../shared/types/task-queue';
import { DEFAULT_MAX_PARALLEL_TASKS } from '../../shared/constants/queue';

interface TaskQueueStoreState {
  /** Main-process queue state keyed by project id */
  statesByProject: Record<string, TaskQueueState>;
  /** Wait diagnostics from pushes or read-only pulls, keyed by project id */
  diagnosticsByProject: Record<string, QueueWaitDiagnosticsResult>;
  setState: (state: TaskQueueState) => void;
  loadState: (projectId: string) => Promise<void>;
  loadDiagnostics: (projectId: string) => Promise<void>;
}

function diagnosticsProjectId(result: QueueWaitDiagnosticsResult): string {
  return result.state === 'ok' ? result.snapshot.projectId : result.projectId;
}

export const useTaskQueueStore = create<TaskQueueStoreState>((set, get) => ({
  statesByProject: {},
  diagnosticsByProject: {},

  setState: (state) => {
    const { projectId, waitDiagnostics } = state;
    set((s) => ({
      statesByProject: { ...s.statesByProject, [projectId]: state },
      diagnosticsByProject: waitDiagnostics && diagnosticsProjectId(waitDiagnostics) === projectId
        ? { ...s.diagnosticsByProject, [projectId]: waitDiagnostics }
        : s.diagnosticsByProject,
    }));
  },

  loadState: async (projectId) => {
    try {
      const result = await window.electronAPI?.getTaskQueueState?.(projectId);
      if (result?.success && result.data?.projectId === projectId) {
        get().setState(result.data);
      }
    } catch {
      // Keep fallback values until the next state event arrives
    }
  },

  loadDiagnostics: async (projectId) => {
    try {
      const result = await window.electronAPI?.getTaskQueueDiagnostics?.(projectId);
      const diagnostics = result?.success ? result.data : undefined;
      if (diagnostics && diagnosticsProjectId(diagnostics) === projectId) {
        set((s) => ({ diagnosticsByProject: { ...s.diagnosticsByProject, [projectId]: diagnostics } }));
      }
    } catch {
      // Keep the current diagnostics until the next successful pull or state event.
    }
  },
}));

/** Select only the wait reason for the given project's task. */
export function selectTaskWaitDiagnostic(
  state: Pick<TaskQueueStoreState, 'diagnosticsByProject'>,
  projectId: string,
  taskId: string,
):
  | { status: 'ok'; diagnostic: QueuedTaskDiagnostic }
  | { status: 'owner_unavailable' | 'diagnostics_stale'; detail: QueueDiagnosticsUnavailableDetail }
  | { status: 'not_evaluated' }
  | undefined {
  const result = state.diagnosticsByProject[projectId];
  if (!result) return undefined;
  if (result.state !== 'ok') return { status: result.state, detail: result.detail };
  const diagnostic = result.snapshot.tasks.find((task) => task.projectId === projectId && task.taskId === taskId);
  return diagnostic ? { status: 'ok', diagnostic } : { status: 'not_evaluated' };
}

/** Max parallel tasks for a project, falling back to the default before the first state arrives. */
export function getMaxParallelTasks(projectId: string): number {
  return useTaskQueueStore.getState().statesByProject[projectId]?.maxParallelTasks ?? DEFAULT_MAX_PARALLEL_TASKS;
}

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueuedTaskDiagnostic, QueueWaitDiagnosticsResult } from '../../../shared/types/task-queue';
import { getMaxParallelTasks, selectTaskWaitDiagnostic, useTaskQueueStore } from '../task-queue-store';

const api = { getTaskQueueState: vi.fn(), getTaskQueueDiagnostics: vi.fn() };

const state = (projectId: string, max: number) => ({
  projectId,
  maxParallelTasks: max,
  inProgressCount: 0,
  queuedTaskIds: [],
  skippedTaskIds: [],
});

function diagnostic(projectId: string, primary: QueuedTaskDiagnostic['primary']): QueuedTaskDiagnostic {
  return { projectId, taskId: 'shared-task', primary, reasons: [primary] };
}

function snapshot(projectId: string, tasks: QueuedTaskDiagnostic[]): QueueWaitDiagnosticsResult {
  return {
    state: 'ok',
    snapshot: {
      version: 1, projectId, tasks, owner: { kind: 'desktop', label: 'Desktop' },
      evaluatedAt: 0, maxParallelTasks: 3, inProgressCount: 1,
    },
  };
}

function select(projectId: string, taskId = 'shared-task') {
  return selectTaskWaitDiagnostic(useTaskQueueStore.getState(), projectId, taskId);
}

describe('task-queue-store', () => {
  beforeEach(() => {
    useTaskQueueStore.setState({ statesByProject: {}, diagnosticsByProject: {} });
    api.getTaskQueueState.mockReset();
    api.getTaskQueueDiagnostics.mockReset();
    (globalThis as Record<string, unknown>).window = { electronAPI: api };
  });

  it('keys state by project', () => {
    useTaskQueueStore.getState().setState(state('a', 5));
    useTaskQueueStore.getState().setState(state('b', 2));
    expect(getMaxParallelTasks('a')).toBe(5);
    expect(getMaxParallelTasks('b')).toBe(2);
  });

  it('falls back to default before state arrives', () => {
    expect(getMaxParallelTasks('none')).toBe(3);
  });

  it('loadState stores a successful result', async () => {
    api.getTaskQueueState.mockResolvedValue({ success: true, data: state('a', 7) });
    await useTaskQueueStore.getState().loadState('a');
    expect(getMaxParallelTasks('a')).toBe(7);
  });

  it('loadState ignores failures', async () => {
    api.getTaskQueueState.mockResolvedValue({ success: false, error: 'x' });
    await useTaskQueueStore.getState().loadState('a');
    expect(useTaskQueueStore.getState().statesByProject.a).toBeUndefined();
  });

  const LOCK = 'daemon (pid 4123 on host X, since 2026-01-01T00:00:00Z)';

  it('stores lockedBy and lockedTaskIds, and clears them on a later state', () => {
    useTaskQueueStore.getState().setState({ ...state('a', 3), lockedBy: LOCK, lockedTaskIds: ['001-a'] });
    expect(useTaskQueueStore.getState().statesByProject.a.lockedBy).toBe(LOCK);
    expect(useTaskQueueStore.getState().statesByProject.a.lockedTaskIds).toEqual(['001-a']);
    useTaskQueueStore.getState().setState(state('a', 3));
    expect(useTaskQueueStore.getState().statesByProject.a.lockedBy).toBeUndefined();
  });

  it('loadState stores lockedBy from the result', async () => {
    api.getTaskQueueState.mockResolvedValue({
      success: true,
      data: { ...state('a', 3), lockedBy: LOCK, lockedTaskIds: ['001-a'] },
    });
    await useTaskQueueStore.getState().loadState('a');
    expect(useTaskQueueStore.getState().statesByProject.a.lockedBy).toBe(LOCK);
  });

  it('keeps projects with the same task id separate across state reads and pushes', async () => {
    const a = diagnostic('a', 'dependencies');
    const b = diagnostic('b', 'parallel_limit');
    api.getTaskQueueState.mockResolvedValue({
      success: true, data: { ...state('b', 3), waitDiagnostics: snapshot('b', [b]) },
    });
    await useTaskQueueStore.getState().loadState('b');
    useTaskQueueStore.getState().setState({ ...state('a', 3), waitDiagnostics: snapshot('a', [b, a]) });

    expect(select('a')).toEqual({ status: 'ok', diagnostic: a });
    expect(select('b')).toEqual({ status: 'ok', diagnostic: b });
    expect(select('c')).toBeUndefined();
    expect(select('a', 'missing')).toEqual({ status: 'not_evaluated' });

    // Even a matching task id in the wrong project is not an evaluation of this task.
    useTaskQueueStore.getState().setState({ ...state('a', 3), waitDiagnostics: snapshot('a', [b]) });
    expect(select('a')).toEqual({ status: 'not_evaluated' });
    expect(select('b')).toEqual({ status: 'ok', diagnostic: b });
  });

  it('does not cache diagnostics returned for a different project', async () => {
    const a = diagnostic('a', 'dependencies');
    useTaskQueueStore.getState().setState({ ...state('a', 3), waitDiagnostics: snapshot('a', [a]) });
    api.getTaskQueueDiagnostics
      .mockResolvedValueOnce({ success: true, data: snapshot('b', [diagnostic('b', 'scheduled')]) })
      .mockResolvedValueOnce({ success: true, data: { state: 'owner_unavailable', projectId: 'b', detail: 'no_snapshot' } });

    await useTaskQueueStore.getState().loadDiagnostics('a');
    await useTaskQueueStore.getState().loadDiagnostics('a');

    expect(api.getTaskQueueDiagnostics).toHaveBeenCalledWith('a');
    expect(select('a')).toEqual({ status: 'ok', diagnostic: a });
    expect(select('b')).toBeUndefined();
  });

  it('replaces a fetched snapshot with explicit stale or unavailable results', async () => {
    const a = diagnostic('a', 'dependencies');
    api.getTaskQueueDiagnostics
      .mockResolvedValueOnce({ success: true, data: snapshot('a', [a]) })
      .mockResolvedValueOnce({ success: true, data: { state: 'diagnostics_stale', projectId: 'a', detail: 'token_mismatch' } })
      .mockResolvedValueOnce({ success: true, data: { state: 'owner_unavailable', projectId: 'a', detail: 'no_snapshot' } });
    const { loadDiagnostics } = useTaskQueueStore.getState();

    await loadDiagnostics('a');
    expect(select('a')).toEqual({ status: 'ok', diagnostic: a });
    await loadDiagnostics('a');
    expect(select('a')).toEqual({ status: 'diagnostics_stale', detail: 'token_mismatch' });
    await loadDiagnostics('a');
    expect(select('a')).toEqual({ status: 'owner_unavailable', detail: 'no_snapshot' });
  });
});

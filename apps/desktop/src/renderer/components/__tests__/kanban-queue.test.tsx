/**
 * @vitest-environment jsdom
 *
 * Queue promotion is main-process only: the board must never promote queued
 * tasks itself when a task leaves in_progress.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { QUEUE_DIAGNOSTICS_REFRESH_MS } from '../../../shared/constants/queue';
import type { Task } from '../../../shared/types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../../hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { KanbanBoard } from '../KanbanBoard';
import { ViewStateProvider } from '../../contexts/ViewStateContext';
import { TooltipProvider } from '../ui/tooltip';
import { useTaskStore } from '../../stores/task-store';
import { useTaskQueueStore } from '../../stores/task-queue-store';

beforeAll(() => {
  (globalThis as Record<string, unknown>).ResizeObserver = class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  };
  (globalThis as Record<string, unknown>).IntersectionObserver = class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  };
});

const makeTask = (id: string, status: Task['status'], projectId = 'p1'): Task => ({
    id,
    specId: id,
    projectId,
    title: id,
    description: '',
    status,
    subtasks: [],
    logs: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });

const ui = (tasks: Task[]) => (
  <TooltipProvider>
    <ViewStateProvider>
      <KanbanBoard tasks={tasks} onTaskClick={vi.fn()} />
    </ViewStateProvider>
  </TooltipProvider>
);

function setQueueLock(projectId: string, lockedBy?: string) {
  useTaskQueueStore.getState().setState({
    projectId, lockedBy, maxParallelTasks: 3, inProgressCount: 0, queuedTaskIds: [], skippedTaskIds: [],
  });
}

describe('KanbanBoard queue', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    useTaskQueueStore.setState({ statesByProject: {}, diagnosticsByProject: {} });
    useTaskStore.setState({ tasks: [] });
  });

  it('does not call updateTaskStatus when a task leaves in_progress', () => {
    const updateTaskStatus = vi.fn().mockResolvedValue({ success: true });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      updateTaskStatus,
      getTaskQueueState: vi.fn().mockResolvedValue({ success: false }),
    };
    const before = [makeTask('a', 'in_progress'), makeTask('q1', 'queue'), makeTask('q2', 'queue')];
    useTaskStore.setState({ tasks: before });
    const { rerender } = render(ui(before));

    const after = [makeTask('a', 'human_review'), makeTask('q1', 'queue'), makeTask('q2', 'queue')];
    useTaskStore.setState({ tasks: after });
    rerender(ui(after));

    expect(updateTaskStatus).not.toHaveBeenCalled();
  });

  it('refreshes only diagnostics while the board has queued tasks and is locked', async () => {
    vi.useFakeTimers();
    const api = {
      getTaskQueueDiagnostics: vi.fn().mockResolvedValue({ success: false }),
      getTaskQueueState: vi.fn().mockResolvedValue({ success: false }),
      getKanbanPreferences: vi.fn().mockResolvedValue({ success: false }),
      updateTaskStatus: vi.fn(),
      startTask: vi.fn(),
      fetchClaudeUsage: vi.fn(),
      requestUsageUpdate: vi.fn(),
      requestAllProfilesUsage: vi.fn(),
    };
    (window as unknown as { electronAPI: unknown }).electronAPI = api;
    const advance = (ms = QUEUE_DIAGNOSTICS_REFRESH_MS) => act(() => vi.advanceTimersByTimeAsync(ms));
    const queued = [makeTask('q1', 'queue')];
    const { rerender, unmount } = render(ui(queued));

    expect(api.getTaskQueueDiagnostics.mock.calls).toEqual([['p1']]);
    await advance();
    expect(api.getTaskQueueDiagnostics).toHaveBeenCalledTimes(1);

    act(() => setQueueLock('p1', 'daemon'));
    for (const mock of Object.values(api)) mock.mockClear();
    await advance(QUEUE_DIAGNOSTICS_REFRESH_MS - 1);
    expect(api.getTaskQueueDiagnostics).not.toHaveBeenCalled();
    await advance(1);
    await advance();
    expect(api.getTaskQueueDiagnostics.mock.calls).toEqual([['p1'], ['p1']]);
    for (const [method, mock] of Object.entries(api)) {
      if (method !== 'getTaskQueueDiagnostics') expect(mock).not.toHaveBeenCalled();
    }

    act(() => setQueueLock('p1'));
    await advance();
    expect(api.getTaskQueueDiagnostics).toHaveBeenCalledTimes(2);

    act(() => setQueueLock('p1', 'daemon'));
    rerender(ui([makeTask('q1', 'backlog')]));
    await advance();
    expect(api.getTaskQueueDiagnostics).toHaveBeenCalledTimes(2);

    // Switch projects while the previous board has an active refresh timer.
    rerender(ui(queued));
    act(() => setQueueLock('p2', 'daemon'));
    rerender(ui([makeTask('q1', 'queue', 'p2')]));
    await advance();
    expect(api.getTaskQueueDiagnostics.mock.calls).toEqual([['p1'], ['p1'], ['p2'], ['p2']]);

    unmount();
    await advance();
    expect(api.getTaskQueueDiagnostics).toHaveBeenCalledTimes(4);
  });
});

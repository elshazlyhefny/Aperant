/**
 * @vitest-environment jsdom
 *
 * zeenha fork: the detail modal offers "Stop on daemon" for a daemon-run task
 * and never calls the local stopTask.
 */
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../../../shared/types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
const stopTask = vi.fn();
const startTaskOrQueue = vi.fn();
const reloadPlanForIncompleteTask = vi.fn();
const toast = vi.fn();
vi.mock('../../../hooks/use-toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('../../../stores/task-store', () => ({
  stopTask: (...a: unknown[]) => stopTask(...a),
  submitReview: vi.fn(), recoverStuckTask: vi.fn(), deleteTask: vi.fn(),
  startTaskOrQueue: (...a: unknown[]) => startTaskOrQueue(...a),
  retryFailedTask: vi.fn(), replanFailedTask: vi.fn(),
  useTaskStore: { getState: () => ({ updateTask: vi.fn() }) },
}));
vi.mock('../../../stores/project-store', () => ({ useProjectStore: () => null }));
vi.mock('../../TaskEditDialog', () => ({ TaskEditDialog: () => null }));
vi.mock('../TaskFileOverlap', () => ({ TaskFileOverlap: () => null }));
vi.mock('../TaskMetadata', () => ({ TaskMetadata: () => null }));
vi.mock('../TaskSubtasks', () => ({ TaskSubtasks: () => null }));
vi.mock('../TaskLogs', () => ({ TaskLogs: () => null }));
vi.mock('../TaskFiles', () => ({ TaskFiles: () => null }));
vi.mock('../TaskReview', () => ({ TaskReview: () => null }));
const makeDetailState = () => ({
  isRunning: true,
  isStuck: true,
  isIncomplete: false,
  isRecovering: false,
  isLoadingPlan: false,
  needsReview: false,
  activeTab: 'overview',
  taskProgress: { completed: 0, total: 1 },
  reloadPlanForIncompleteTask,
});
let detailState: ReturnType<typeof makeDetailState>;
vi.mock('../hooks/useTaskDetail', () => ({
  useTaskDetail: () =>
    new Proxy(
      detailState,
      { get: (target, key) => (key in target ? target[key as keyof typeof target] : vi.fn()) }
    ),
}));

import { TaskDetailModal } from '../TaskDetailModal';
import { useTaskQueueStore } from '../../../stores/task-queue-store';
import { useDaemonStopStore } from '../../../stores/daemon-stop-store';

const makeTask = (overrides: Partial<Task> = {}): Task => ({
  id: 't1', specId: '025-x', projectId: 'p1', title: 'T', description: '', status: 'in_progress',
  subtasks: [], logs: [], createdAt: new Date(), updatedAt: new Date(),
  ...overrides,
});

const daemonStopTask = vi.fn();

function setLockedTaskIds(lockedTaskIds: string[]) {
  useTaskQueueStore.setState({ statesByProject: { p1: { lockedTaskIds } } } as never);
}

beforeEach(() => {
  stopTask.mockReset();
  startTaskOrQueue.mockReset().mockResolvedValue({ success: true });
  reloadPlanForIncompleteTask.mockReset().mockResolvedValue(true);
  toast.mockReset();
  detailState = makeDetailState();
  daemonStopTask.mockReset().mockResolvedValue({ success: true });
  (window as unknown as { electronAPI: unknown }).electronAPI = { daemonStopTask };
  useDaemonStopStore.setState({ pendingByTask: {}, errorByTask: {} });
  setLockedTaskIds(['t1']);
});

describe('TaskDetailModal daemon stop', () => {
  it('shows Stop on daemon (even when the local agent looks stuck) and stops over IPC', async () => {
    render(<TaskDetailModal open task={makeTask()} onOpenChange={vi.fn()} />);
    expect(screen.queryByText('Recover Task')).not.toBeInTheDocument();
    expect(screen.queryByText('Task Appears Stuck')).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByTestId('task-detail-daemon-stop')));
    expect(daemonStopTask).toHaveBeenCalledWith('t1');
    expect(stopTask).not.toHaveBeenCalled();
  });

  it.each<{ label: string; isIncomplete: boolean; reviewReason?: Task['reviewReason'] }>([
    { label: 'incomplete', isIncomplete: true },
    { label: 'account_required', isIncomplete: false, reviewReason: 'account_required' },
  ])('offers daemon stop instead of Resume for $label', async ({ isIncomplete, reviewReason }) => {
    detailState.isIncomplete = isIncomplete;
    detailState.isStuck = false;
    render(<TaskDetailModal open task={makeTask({ reviewReason })} onOpenChange={vi.fn()} />);

    if (isIncomplete) expect(screen.getByText('Task Incomplete')).toBeInTheDocument();
    expect(screen.queryByText('Resume Task')).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByTestId('task-detail-daemon-stop')));
    expect(daemonStopTask).toHaveBeenCalledWith('t1');
    expect(stopTask).not.toHaveBeenCalled();
    expect(startTaskOrQueue).not.toHaveBeenCalled();
    expect(reloadPlanForIncompleteTask).not.toHaveBeenCalled();
  });

  it('validates the plan before starting when daemon ownership clears', async () => {
    detailState.isIncomplete = true;
    detailState.isStuck = false;
    render(<TaskDetailModal open task={makeTask()} onOpenChange={vi.fn()} />);
    expect(screen.getByTestId('task-detail-daemon-stop')).toBeInTheDocument();

    act(() => setLockedTaskIds([]));
    expect(screen.queryByTestId('task-detail-daemon-stop')).not.toBeInTheDocument();
    const resumeButtons = screen.getAllByText('Resume Task');
    expect(resumeButtons).toHaveLength(2);
    await act(async () => fireEvent.click(resumeButtons[1]));
    expect(reloadPlanForIncompleteTask).toHaveBeenCalledOnce();
    expect(startTaskOrQueue).toHaveBeenCalledWith('t1');
    expect(reloadPlanForIncompleteTask.mock.invocationCallOrder[0])
      .toBeLessThan(startTaskOrQueue.mock.invocationCallOrder[0]);
    expect(stopTask).not.toHaveBeenCalled();
    expect(daemonStopTask).not.toHaveBeenCalled();
  });

  it('does not start a local resume when plan validation fails', async () => {
    setLockedTaskIds([]);
    detailState.isIncomplete = true;
    detailState.isStuck = false;
    reloadPlanForIncompleteTask.mockResolvedValue(false);
    render(<TaskDetailModal open task={makeTask()} onOpenChange={vi.fn()} />);

    const resumeButtons = screen.getAllByText('Resume Task');
    expect(resumeButtons).toHaveLength(2);
    await act(async () => fireEvent.click(resumeButtons[1]));
    expect(reloadPlanForIncompleteTask).toHaveBeenCalledOnce();
    expect(startTaskOrQueue).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Cannot Resume Task',
      variant: 'destructive',
      duration: 5000,
    }));
  });
});

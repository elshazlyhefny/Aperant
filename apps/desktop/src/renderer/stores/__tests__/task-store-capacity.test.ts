/**
 * @vitest-environment jsdom
 */

/**
 * zeenha fork: the board's capacity check counts ai_review tasks whose agent is
 * running, as reported by the main-process queue state (reviewRunningTaskIds).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Project, Task, TaskStatus } from '../../../shared/types';

const mockStartTask = vi.fn();
const mockUpdateTaskStatus = vi.fn();

vi.stubGlobal('window', {
  electronAPI: {
    startTask: mockStartTask,
    updateTaskStatus: mockUpdateTaskStatus,
  }
});

function makeTask(id: string, status: TaskStatus, metadata: Task['metadata'] = {}): Task {
  return {
    id,
    specId: id,
    projectId: 'p1',
    title: id,
    description: '',
    status,
    subtasks: [],
    logs: [],
    metadata,
    createdAt: new Date(),
    updatedAt: new Date()
  } as Task;
}

describe('isQueueAtCapacity with running AI review tasks', () => {
  let mod: typeof import('../task-store');

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    mockUpdateTaskStatus.mockResolvedValue({ success: true });
    mod = await import('../task-store');
    const { useProjectStore } = await import('../project-store');
    const { useTaskQueueStore } = await import('../task-queue-store');
    useProjectStore.setState({
      projects: [{ id: 'p1', name: 'p1', path: '/tmp/p1', settings: { maxParallelTasks: 2 } } as unknown as Project],
      activeProjectId: 'p1',
      selectedProjectId: 'p1',
    });
    useTaskQueueStore.getState().setState({
      projectId: 'p1',
      maxParallelTasks: 2,
      inProgressCount: 2,
      reviewRunningTaskIds: ['qa1', 'qa2'],
      queuedTaskIds: [],
      skippedTaskIds: [],
    });
  });

  it('is full when running AI review tasks fill the limit', () => {
    mod.useTaskStore.setState({ tasks: [makeTask('qa1', 'ai_review'), makeTask('qa2', 'ai_review'), makeTask('b', 'backlog')] });
    expect(mod.isQueueAtCapacity()).toBe(true);
  });

  it('counts coding and running AI review together', () => {
    mod.useTaskStore.setState({ tasks: [makeTask('code', 'in_progress'), makeTask('qa1', 'ai_review')] });
    expect(mod.isQueueAtCapacity()).toBe(true);
  });

  it('does not count an AI review task with no running agent', () => {
    mod.useTaskStore.setState({ tasks: [makeTask('qa1', 'ai_review'), makeTask('stale', 'ai_review')] });
    expect(mod.isQueueAtCapacity()).toBe(false);
  });

  it('does not count a reported id whose task has moved on', () => {
    mod.useTaskStore.setState({ tasks: [makeTask('qa1', 'ai_review'), makeTask('qa2', 'human_review')] });
    expect(mod.isQueueAtCapacity()).toBe(false);
  });

  it('queues a task started while running AI review fills the limit', async () => {
    mod.useTaskStore.setState({ tasks: [makeTask('qa1', 'ai_review'), makeTask('qa2', 'ai_review'), makeTask('b', 'backlog')] });
    const result = await mod.startTaskOrQueue('b');
    expect(result).toEqual({ action: 'queued', success: true });
    expect(mockStartTask).not.toHaveBeenCalled();
  });

  // zeenha fork: an in_progress card left over from a previous app run frees its slot
  it('does not count an in_progress task the queue reports as idle', async () => {
    const { useTaskQueueStore } = await import('../task-queue-store');
    useTaskQueueStore.getState().setState({
      projectId: 'p1',
      maxParallelTasks: 2,
      inProgressCount: 1,
      idleInProgressTaskIds: ['left'],
      queuedTaskIds: [],
      skippedTaskIds: [],
    });
    mod.useTaskStore.setState({ tasks: [makeTask('left', 'in_progress'), makeTask('code', 'in_progress')] });
    expect(mod.isQueueAtCapacity()).toBe(false);
  });
});

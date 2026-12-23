/** zeenha fork: wait reasons come from read-only observations of the queue owner. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, Task } from '../../shared/types';
import { QUEUE_WAIT_REASON_CODES } from '../../shared/types/task-queue';
import {
  CAPACITY_BACKOFF_BASE_MS,
  CAPACITY_BACKOFF_MAX_MS,
  type CapacityCheckResult,
  type PromoteResult,
  TaskQueueManager
} from '../task-queue-manager';

vi.mock('../log-port', () => ({
  appLogPort: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() }
}));

const NOW = new Date('2026-11-28T10:00:00Z').getTime();
const OWNER = { kind: 'desktop', label: 'Desktop' } as const;
const MAX_TIMER_MS = 2_147_483_647;
let seq = 0;

function makeTask(id: string, status: Task['status'], options: Partial<Task> = {}): Task {
  return {
    id,
    specId: id,
    projectId: 'p1',
    title: id,
    description: '',
    status,
    subtasks: [],
    logs: [],
    createdAt: new Date(1000 + seq++),
    updatedAt: new Date(),
    ...options
  };
}

describe('TaskQueueManager queue diagnostics', () => {
  const managers: TaskQueueManager[] = [];

  function setup(tasks: Task[], maxParallelTasks = 1) {
    const projects = ['p1', 'p2'].map(
      (id) => ({ id, name: id, path: `/tmp/${id}`, settings: { maxParallelTasks } }) as Project
    );
    const promote = vi.fn(async (taskId: string, projectId: string): Promise<PromoteResult> => {
      const task = tasks.find((t) => t.id === taskId && t.projectId === projectId);
      if (!task) return { success: false, error: 'Missing fixture task' };
      task.status = 'in_progress';
      return { success: true };
    });
    const checkCapacity = vi.fn(async (): Promise<CapacityCheckResult> => ({ ok: true }));
    const canProcess = vi.fn(() => ({ ok: true as const }));
    const emitState = vi.fn();
    const mgr = new TaskQueueManager({
      getTasks: (projectId) => tasks.filter((t) => t.projectId === projectId),
      getProjects: () => projects,
      promote,
      checkCapacity,
      canProcess,
      emitState
    });
    managers.push(mgr);
    return { mgr, promote, checkCapacity, canProcess, emitState };
  }

  beforeEach(() => {
    seq = 0;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    for (const mgr of managers.splice(0)) mgr.dispose();
    vi.useRealTimers();
  });

  it('reports held and scheduled tasks without assigning them a position, and sorts active tasks oldest first', () => {
    const blocker = makeTask('blocker', 'pr_created', { title: 'Merge first' });
    const dependent = makeTask('dependent', 'queue', { metadata: { taskDependencies: [blocker.id] } });
    const running = makeTask('running', 'in_progress');
    const held = makeTask('held', 'queue', { metadata: { holdUntilTaskId: running.id } });
    const scheduled = makeTask('scheduled', 'queue', { metadata: { scheduleId: 'nightly' } });
    const first = makeTask('first', 'queue');
    const second = makeTask('second', 'queue');
    const archived = makeTask('archived', 'queue', { metadata: { archivedAt: '2026-01-01' } });
    const { mgr } = setup([second, archived, held, running, first, dependent, blocker, scheduled]);

    expect(mgr.getQueueDiagnostics('p1', OWNER, NOW + 42)).toEqual({
      version: 1,
      projectId: 'p1',
      projectPath: '/tmp/p1',
      owner: OWNER,
      evaluatedAt: NOW + 42,
      inProgressCount: 1,
      maxParallelTasks: 1,
      tasks: [
        {
          taskId: 'dependent',
          projectId: 'p1',
          primary: 'dependencies',
          reasons: ['dependencies', 'parallel_limit'],
          blockers: [{ taskId: 'blocker', title: 'Merge first', reason: 'pr_not_merged' }]
        },
        {
          taskId: 'held',
          projectId: 'p1',
          primary: 'overlap_hold',
          reasons: ['overlap_hold', 'parallel_limit'],
          holdUntilTaskId: 'running'
        },
        { taskId: 'scheduled', projectId: 'p1', primary: 'scheduled', reasons: ['scheduled'] },
        { taskId: 'first', projectId: 'p1', primary: 'parallel_limit', reasons: ['parallel_limit'], position: 1 },
        { taskId: 'second', projectId: 'p1', primary: 'parallel_limit', reasons: ['parallel_limit'], position: 2 }
      ]
    });
  });

  it('keeps secondary reasons in precedence order and emits only shared reason codes', () => {
    const running = makeTask('running', 'in_progress');
    const held = makeTask('held', 'queue', {
      metadata: { holdUntilTaskId: running.id, taskDependencies: [running.id] }
    });
    const scheduled = makeTask('scheduled', 'queue', { metadata: { ...held.metadata, scheduleId: 'nightly' } });
    const eligible = makeTask('eligible', 'queue');
    const { mgr } = setup([running, held, scheduled, eligible]);
    mgr.reportCapacityExhausted('p1', 'limited');

    const { tasks } = mgr.getQueueDiagnostics('p1', OWNER);
    expect(tasks.map(({ primary }) => primary)).toEqual(['dependencies', 'scheduled', 'account_capacity']);
    expect(tasks.map(({ reasons }) => reasons)).toEqual([
      ['dependencies', 'overlap_hold', 'account_capacity', 'parallel_limit'],
      ['scheduled', 'dependencies', 'overlap_hold', 'account_capacity', 'parallel_limit'],
      ['account_capacity', 'parallel_limit']
    ]);
    for (const { primary, reasons } of tasks) {
      for (const code of [primary, ...reasons]) expect(QUEUE_WAIT_REASON_CODES).toContain(code);
    }
  });

  it('distinguishes a failed promotion from a task whose successful promotion is not yet reflected on disk', async () => {
    const failed = makeTask('failed', 'queue');
    const starting = makeTask('starting', 'queue');
    const { mgr, promote } = setup([failed, starting]);
    promote.mockResolvedValueOnce({ success: false, error: 'failed to promote' });
    promote.mockResolvedValueOnce({ success: true }); // leave status as 'queue'
    await mgr.requestProcess('p1');

    const snapshot = mgr.getQueueDiagnostics('p1', OWNER);
    expect(snapshot.inProgressCount).toBe(1);
    expect(snapshot.tasks).toEqual([
      {
        taskId: 'failed',
        projectId: 'p1',
        primary: 'promotion_failed',
        reasons: ['promotion_failed', 'parallel_limit'],
        position: 1
      },
      { taskId: 'starting', projectId: 'p1', primary: 'starting', reasons: ['starting'] }
    ]);

    starting.status = 'done';
    expect(mgr.getQueueDiagnostics('p1', OWNER).tasks.map((t) => t.taskId)).toEqual(['failed']);
    starting.status = 'queue';
    // Observation must not prune the promoted marker. Only a pass or status event may do that.
    expect(mgr.getQueueDiagnostics('p1', OWNER)).toEqual(snapshot);
  });

  it('reads a known reset for all eligible tasks, never exposing the raw capacity reason', async () => {
    const sensitive = ['sk-ant-api03-FAKE', 'Bearer abc.def', 'https://x.test/?token=SECRET', '401 invalid x-api-key'];
    const { mgr, checkCapacity } = setup([makeTask('first', 'queue'), makeTask('second', 'queue')]);
    const retryAt = NOW + 5 * 60_000;
    checkCapacity.mockResolvedValueOnce({ ok: false, retryAt, reason: sensitive.join(' ') });
    await mgr.requestProcess('p1');

    const snapshot = mgr.getQueueDiagnostics('p1', OWNER);
    expect(snapshot.tasks).toEqual(
      ['first', 'second'].map((taskId, index) => ({
        taskId,
        projectId: 'p1',
        position: index + 1,
        primary: 'account_capacity',
        reasons: ['account_capacity'],
        retryAt,
        retryKind: 'known_reset'
      }))
    );
    const serialized = JSON.stringify(snapshot);
    for (const text of sensitive) expect(serialized).not.toContain(text);
  });

  it.each([
    { label: 'unknown reset', retryAt: undefined, delay: CAPACITY_BACKOFF_BASE_MS },
    { label: 'reset past the maximum timer delay', retryAt: NOW + MAX_TIMER_MS + 1, delay: MAX_TIMER_MS }
  ])('labels a $label as estimated backoff', async ({ retryAt, delay }) => {
    const { mgr, checkCapacity } = setup([makeTask('queued', 'queue')]);
    checkCapacity.mockResolvedValueOnce({ ok: false, reason: 'limited', retryAt });
    await mgr.requestProcess('p1');

    expect(mgr.getQueueDiagnostics('p1', OWNER).tasks[0]).toMatchObject({
      primary: 'account_capacity',
      retryAt: NOW + delay,
      retryKind: 'estimated_backoff'
    });
  });

  it('labels a reported reset clamped to the cooldown cap as estimated without changing its delay', () => {
    const { mgr } = setup([makeTask('queued', 'queue')]);
    mgr.reportCapacityExhausted('p1', 'weekly limit', NOW + 3 * 86_400_000);

    const retryAt = NOW + CAPACITY_BACKOFF_MAX_MS;
    expect(mgr.getQueueDiagnostics('p1', OWNER).tasks[0]).toMatchObject({
      primary: 'account_capacity',
      retryAt,
      retryKind: 'estimated_backoff'
    });
    expect(mgr.getState('p1')).toMatchObject({ capacityBlockedUntil: retryAt, capacityRetryEstimated: true });
  });

  it('does not promote, check providers or locks, emit state, reorder tasks, or create or clear timers', () => {
    const older = makeTask('older', 'queue');
    const newer = makeTask('newer', 'queue');
    const { mgr, promote, checkCapacity, canProcess, emitState } = setup([newer, older]);

    const verifyRead = () => {
      const before = mgr.getState('p1');
      const timers = vi.getTimerCount();
      const snapshot = mgr.getQueueDiagnostics('p1', OWNER);
      expect(mgr.getState('p1')).toEqual(before);
      expect(mgr.getState('p1').queuedTaskIds).toEqual(['older', 'newer']);
      expect(vi.getTimerCount()).toBe(timers);
      return snapshot;
    };

    expect(verifyRead().tasks.map((t) => t.primary)).toEqual(['awaiting_pass', 'awaiting_pass']);
    mgr.reportCapacityExhausted('p1', 'limited');
    expect(verifyRead().tasks.map((t) => t.primary)).toEqual(['account_capacity', 'account_capacity']);
    expect(promote).not.toHaveBeenCalled();
    expect(checkCapacity).not.toHaveBeenCalled();
    expect(canProcess).not.toHaveBeenCalled();
    expect(emitState).not.toHaveBeenCalled();
  });

  it('drops the capacity reason once the retry timer runs a successful capacity check', async () => {
    const { mgr, promote, checkCapacity } = setup([makeTask('first', 'queue'), makeTask('second', 'queue')]);
    checkCapacity.mockResolvedValueOnce({ ok: false, reason: 'limited' });
    await mgr.requestProcess('p1');
    expect(mgr.getQueueDiagnostics('p1', OWNER).tasks.map((t) => t.primary)).toEqual([
      'account_capacity',
      'account_capacity'
    ]);

    await vi.advanceTimersByTimeAsync(CAPACITY_BACKOFF_BASE_MS);
    expect(checkCapacity).toHaveBeenCalledTimes(2);
    expect(promote.mock.calls).toEqual([['first', 'p1']]);
    expect(mgr.getQueueDiagnostics('p1', OWNER).tasks).toEqual([
      { taskId: 'second', projectId: 'p1', primary: 'parallel_limit', reasons: ['parallel_limit'], position: 1 }
    ]);
  });

  it('drops a completed dependency without changing which task is promoted next', async () => {
    async function run(inspect: boolean) {
      const parent = makeTask('parent', 'human_review');
      const child = makeTask('child', 'queue', { metadata: { taskDependencies: [parent.id] } });
      const later = makeTask('later', 'queue');
      const { mgr, promote } = setup([parent, child, later]);
      if (inspect) expect(mgr.getQueueDiagnostics('p1', OWNER).tasks[0].primary).toBe('dependencies');
      parent.status = 'done';
      if (inspect) expect(mgr.getQueueDiagnostics('p1', OWNER).tasks[0].primary).toBe('awaiting_pass');
      await mgr.onTaskStatusChanged(parent.id, parent.status, 'p1');
      if (inspect) expect(mgr.getQueueDiagnostics('p1', OWNER).tasks.map((t) => t.taskId)).toEqual(['later']);
      return promote.mock.calls;
    }

    const withoutDiagnostics = await run(false);
    expect(withoutDiagnostics).toEqual([['child', 'p1']]);
    expect(await run(true)).toEqual(withoutDiagnostics);
  });

  it('isolates capacity, running counts, and dependency lookup between projects', () => {
    const { mgr } = setup([
      makeTask('same-id', 'queue'),
      makeTask('p2-runner', 'in_progress', { projectId: 'p2' }),
      makeTask('same-id', 'queue', { projectId: 'p2' }),
      makeTask('p1-dependent', 'queue', { metadata: { taskDependencies: ['p2-runner'] } })
    ]);
    mgr.reportCapacityExhausted('p1', 'limited');

    const first = mgr.getQueueDiagnostics('p1', OWNER);
    expect(first.inProgressCount).toBe(0);
    expect(first.tasks[0]).toMatchObject({ taskId: 'same-id', projectId: 'p1', reasons: ['account_capacity'] });
    expect(first.tasks[1]).toMatchObject({
      taskId: 'p1-dependent',
      projectId: 'p1',
      primary: 'dependencies',
      blockers: [{ taskId: 'p2-runner', reason: 'missing' }]
    });
    const second = mgr.getQueueDiagnostics('p2', OWNER);
    expect(second.inProgressCount).toBe(1);
    expect(second.tasks).toEqual([
      { taskId: 'same-id', projectId: 'p2', primary: 'parallel_limit', reasons: ['parallel_limit'], position: 1 }
    ]);
  });


  it('names the running task that touches the same files and gives the waiting task no position', () => {
    const files = { affectedFiles: ['page.vue'] };
    const running = makeTask('running', 'in_progress', { title: 'Edits the page', metadata: files });
    const waiting = makeTask('waiting', 'queue', { metadata: files });
    const { mgr } = setup([running, waiting, makeTask('next', 'queue')], 3);

    expect(mgr.getQueueDiagnostics('p1', OWNER).tasks).toEqual([
      {
        taskId: 'waiting',
        projectId: 'p1',
        primary: 'file_overlap',
        reasons: ['file_overlap'],
        overlapsWith: { taskId: 'running', title: 'Edits the page' }
      },
      { taskId: 'next', projectId: 'p1', primary: 'awaiting_pass', reasons: ['awaiting_pass'], position: 1 }
    ]);
  });
});

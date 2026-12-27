import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Project, Task } from '../../shared/types';

vi.mock('../log-port', () => ({
  appLogPort: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

import { MAX_AUTO_RESUMES, TaskQueueManager, type TaskQueueDeps } from '../task-queue-manager';

let seq = 0;
function makeTask(id: string, status: string, opts: { createdAt?: number; archived?: boolean } = {}): Task {
  return {
    id,
    specId: id,
    projectId: 'p1',
    title: id,
    description: '',
    status,
    subtasks: [],
    logs: [],
    createdAt: new Date(opts.createdAt ?? 1000 + seq++),
    updatedAt: new Date(),
    metadata: opts.archived ? { archivedAt: '2026-01-01' } : undefined,
  } as unknown as Task;
}

function makeProject(id: string, max?: number): Project {
  return { id, name: id, path: `/tmp/${id}`, settings: max === undefined ? {} : { maxParallelTasks: max } } as unknown as Project;
}

function setup(projects: Project[], tasksByProject: Record<string, Task[]>, failIds: string[] = []) {
  const promote = vi.fn(async (taskId: string, projectId: string) => {
    if (failIds.includes(taskId)) return { success: false, error: 'boom' };
    const t = tasksByProject[projectId].find((x) => x.id === taskId);
    if (t) t.status = 'in_progress' as Task['status'];
    return { success: true };
  });
  const emitState = vi.fn();
  const mgr = new TaskQueueManager({
    getProjects: () => projects,
    getTasks: (id) => tasksByProject[id] ?? [],
    promote,
    emitState,
  });
  return { mgr, promote, emitState };
}

const promotedOrder = (promote: { mock: { calls: unknown[][] } }) => promote.mock.calls.map((c) => c[0]);

describe('TaskQueueManager', () => {
  beforeEach(() => { seq = 0; });

  it('promotes oldest first', async () => {
    const tasks = [makeTask('new', 'queue', { createdAt: 3000 }), makeTask('old', 'queue', { createdAt: 1000 }), makeTask('mid', 'queue', { createdAt: 2000 })];
    const { mgr, promote } = setup([makeProject('p1', 2)], { p1: tasks });
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['old', 'mid']);
  });

  it('promotes exactly (max - running) tasks', async () => {
    const tasks = [makeTask('r1', 'in_progress'), makeTask('q1', 'queue'), makeTask('q2', 'queue'), makeTask('q3', 'queue')];
    const { mgr, promote } = setup([makeProject('p1', 2)], { p1: tasks });
    await mgr.requestProcess('p1');
    expect(promote).toHaveBeenCalledTimes(1);
    expect(mgr.getState('p1')).toMatchObject({ maxParallelTasks: 2, inProgressCount: 2, queuedTaskIds: ['q2', 'q3'] });
  });

  it('uses the default limit when no setting exists', async () => {
    const tasks = Array.from({ length: 6 }, (_, i) => makeTask(`q${i}`, 'queue'));
    const { mgr, promote } = setup([makeProject('p1')], { p1: tasks });
    await mgr.requestProcess();
    expect(promote).toHaveBeenCalledTimes(3);
  });

  it('keeps per-project limits independent', async () => {
    const a = [makeTask('a1', 'queue'), makeTask('a2', 'queue'), makeTask('a3', 'queue')];
    const b = [makeTask('b1', 'queue'), makeTask('b2', 'queue'), makeTask('b3', 'queue')];
    const { mgr, promote } = setup([makeProject('p1', 1), makeProject('p2', 2)], { p1: a, p2: b });
    await mgr.requestProcess();
    expect(promote.mock.calls.filter((c) => c[1] === 'p1')).toHaveLength(1);
    expect(promote.mock.calls.filter((c) => c[1] === 'p2')).toHaveLength(2);
  });

  it('ignores archived tasks', async () => {
    const tasks = [makeTask('run', 'in_progress', { archived: true }), makeTask('arch', 'queue', { archived: true }), makeTask('q1', 'queue')];
    const { mgr, promote } = setup([makeProject('p1', 1)], { p1: tasks });
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['q1']);
  });

  it('skips a failed promotion and promotes the next task', async () => {
    const tasks = [makeTask('bad', 'queue', { createdAt: 1 }), makeTask('good', 'queue', { createdAt: 2 })];
    const { mgr, promote } = setup([makeProject('p1', 1)], { p1: tasks }, ['bad']);
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['bad', 'good']);
    expect(mgr.getState('p1').skippedTaskIds).toEqual(['bad']);
  });

  it('stops after 10 consecutive failures', async () => {
    const tasks = Array.from({ length: 15 }, (_, i) => makeTask(`q${i}`, 'queue', { createdAt: i }));
    const { mgr, promote } = setup([makeProject('p1', 3)], { p1: tasks }, tasks.map((t) => t.id));
    await mgr.requestProcess('p1');
    expect(promote).toHaveBeenCalledTimes(10);
  });

  it('promotes when a task moves to human_review with no renderer view', async () => {
    const tasks = [makeTask('r1', 'in_progress'), makeTask('q1', 'queue')];
    const { mgr, promote, emitState } = setup([makeProject('p1', 1)], { p1: tasks });
    await mgr.requestProcess('p1');
    expect(promote).not.toHaveBeenCalled();
    tasks[0].status = 'human_review' as Task['status'];
    await mgr.onTaskStatusChanged('r1', 'human_review', 'p1');
    expect(promotedOrder(promote)).toEqual(['q1']);
    expect(emitState).toHaveBeenLastCalledWith('p1', expect.objectContaining({ inProgressCount: 1 }));
  });

  it('does not process on an in_progress status change', async () => {
    const { mgr, promote } = setup([makeProject('p1', 2)], { p1: [makeTask('q1', 'queue')] });
    await mgr.onTaskStatusChanged('x', 'in_progress', 'p1');
    expect(promote).not.toHaveBeenCalled();
  });

  it('starts each task once for simultaneous requests and respects the limit', async () => {
    const tasks = [makeTask('q1', 'queue'), makeTask('q2', 'queue'), makeTask('q3', 'queue')];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const projects = [makeProject('p1', 2)];
    const promote = vi.fn(async (taskId: string) => {
      await gate;
      const t = tasks.find((x) => x.id === taskId);
      if (t) t.status = 'in_progress' as Task['status'];
      return { success: true };
    });
    const mgr = new TaskQueueManager({ getProjects: () => projects, getTasks: () => tasks, promote });
    const both = Promise.all([mgr.onTaskStatusChanged('a', 'human_review', 'p1'), mgr.requestProcess('p1')]);
    await Promise.resolve();
    release();
    await both;
    expect(promotedOrder(promote)).toEqual(['q1', 'q2']);
    expect(tasks.filter((t) => t.status === 'in_progress')).toHaveLength(2);
  });

  it('counts a promoted task whose file status is still queue toward capacity', async () => {
    const tasks = [makeTask('q1', 'queue'), makeTask('q2', 'queue')];
    const promote = vi.fn(async () => ({ success: true })); // never flips status
    const mgr = new TaskQueueManager({ getProjects: () => [makeProject('p1', 1)], getTasks: () => tasks, promote });
    await mgr.requestProcess('p1');
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['q1']);
    expect(mgr.getState('p1')).toMatchObject({ inProgressCount: 1, queuedTaskIds: ['q2'] });
    // Once the task moves on, it is pruned and the slot frees up
    tasks[0].status = 'human_review' as Task['status'];
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['q1', 'q2']);
  });

  it('does not stall when a promoted task is dragged back to the queue', async () => {
    const tasks = [makeTask('a', 'queue', { createdAt: 1 }), makeTask('b', 'queue', { createdAt: 2 })];
    const promote = vi.fn(async () => ({ success: true })); // never flips status
    const mgr = new TaskQueueManager({ getProjects: () => [makeProject('p1', 1)], getTasks: () => tasks, promote });
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['a']);
    // User drags the running task back to the Queue column
    await mgr.onTaskStatusChanged('a', 'queue', 'p1');
    // 'a' is re-considered (oldest) instead of holding a phantom slot
    expect(promotedOrder(promote)).toEqual(['a', 'a']);
    expect(mgr.getState('p1')).toMatchObject({ inProgressCount: 1, queuedTaskIds: ['b'] });
  });

  it('holds a task until its dependencies are done, without marking it failed', async () => {
    const parent = makeTask('parent', 'human_review', { createdAt: 1 });
    const child = makeTask('child', 'queue', { createdAt: 2 });
    child.metadata = { taskDependencies: ['parent'] } as Task['metadata'];
    const later = makeTask('later', 'queue', { createdAt: 3 });
    const { mgr, promote, emitState } = setup([makeProject('p1', 1)], { p1: [parent, child, later] });

    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['later']);
    expect(emitState.mock.calls.at(-1)?.[1].skippedTaskIds).toEqual([]);

    later.status = 'done' as Task['status'];
    parent.status = 'done' as Task['status'];
    await mgr.onTaskStatusChanged('parent', 'done', 'p1');
    expect(promotedOrder(promote)).toEqual(['later', 'child']);
  });

  it('holds a task waiting for an overlapping task until that task finishes', async () => {
    const blocker = makeTask('blocker', 'in_progress', { createdAt: 1 });
    const held = makeTask('held', 'queue', { createdAt: 2 });
    held.metadata = { holdUntilTaskId: 'blocker' } as Task['metadata'];
    const { mgr, promote } = setup([makeProject('p1', 3)], { p1: [blocker, held] });
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual([]);
    blocker.status = 'human_review' as Task['status'];
    await mgr.onTaskStatusChanged('blocker', 'human_review', 'p1');
    expect(promotedOrder(promote)).toEqual(['held']);
  });

  it('leaves scheduled tasks to the scheduler', async () => {
    const scheduled = makeTask('scheduled', 'queue', { createdAt: 1 });
    scheduled.metadata = { scheduleId: 's1' } as Task['metadata'];
    const manual = makeTask('manual', 'queue', { createdAt: 2 });
    const { mgr, promote } = setup([makeProject('p1', 2)], { p1: [scheduled, manual] });
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['manual']);
  });

  it('keeps going when one project throws', async () => {
    const good = [makeTask('g1', 'queue')];
    const promote = vi.fn(async () => ({ success: true }));
    const mgr = new TaskQueueManager({
      getProjects: () => [makeProject('bad', 1), makeProject('p1', 1)],
      getTasks: (id) => { if (id === 'bad') throw new Error('x'); return good; },
      promote,
    });
    await mgr.requestProcess();
    expect(promotedOrder(promote)).toEqual(['g1']);
  });
});

describe('TaskQueueManager queue lock', () => {
  it('skips promotion and reports lockedBy when canProcess is not ok', async () => {
    const tasks = { p1: [makeTask('a', 'queue')] };
    const promote = vi.fn(async () => ({ success: true }));
    const emitState = vi.fn();
    const mgr = new TaskQueueManager({
      getProjects: () => [makeProject('p1', 2)],
      getTasks: (id) => tasks[id as 'p1'] ?? [],
      promote,
      emitState,
      canProcess: () => ({ ok: false, heldBy: 'daemon (pid 1)' }),
    });
    await mgr.requestProcess('p1');
    expect(promote).not.toHaveBeenCalled();
    expect(emitState.mock.calls[0][1].lockedBy).toBe('daemon (pid 1)');
  });

  it('passes lockedTaskIds through on the locked emit', async () => {
    const emitState = vi.fn();
    const mgr = new TaskQueueManager({
      getProjects: () => [makeProject('p1', 2)],
      getTasks: () => [makeTask('a', 'queue')],
      promote: vi.fn(async () => ({ success: true })),
      emitState,
      canProcess: () => ({ ok: false, heldBy: 'daemon (pid 1)', runningTaskIds: ['x', 'y'] }),
    });
    await mgr.requestProcess('p1');
    expect(emitState.mock.calls[0][1].lockedTaskIds).toEqual(['x', 'y']);
  });

  it('getStateWithLock returns lockedBy and ids when canProcess is not ok', () => {
    const mgr = new TaskQueueManager({
      getProjects: () => [makeProject('p1', 2)],
      getTasks: () => [],
      promote: vi.fn(async () => ({ success: true })),
      canProcess: () => ({ ok: false, heldBy: 'daemon (pid 1)', runningTaskIds: ['x'] }),
    });
    const state = mgr.getStateWithLock('p1');
    expect(state.lockedBy).toBe('daemon (pid 1)');
    expect(state.lockedTaskIds).toEqual(['x']);
  });

  it('getStateWithLock omits lockedTaskIds when there are none', () => {
    const mgr = new TaskQueueManager({
      getProjects: () => [makeProject('p1', 2)],
      getTasks: () => [],
      promote: vi.fn(async () => ({ success: true })),
      canProcess: () => ({ ok: false, heldBy: 'desktop app' }),
    });
    const state = mgr.getStateWithLock('p1');
    expect(state.lockedBy).toBe('desktop app');
    expect('lockedTaskIds' in state).toBe(false);
  });

  it('getStateWithLock returns no lockedBy when canProcess is ok', () => {
    const mgr = new TaskQueueManager({
      getProjects: () => [makeProject('p1', 2)],
      getTasks: () => [],
      promote: vi.fn(async () => ({ success: true })),
      canProcess: () => ({ ok: true }),
    });
    const state = mgr.getStateWithLock('p1');
    expect(state.lockedBy).toBeUndefined();
    expect(state.lockedTaskIds).toBeUndefined();
  });

  it('promotes when canProcess is ok', async () => {
    const tasks = { p1: [makeTask('a', 'queue')] };
    const promote = vi.fn(async () => ({ success: true }));
    const mgr = new TaskQueueManager({
      getProjects: () => [makeProject('p1', 2)],
      getTasks: (id) => tasks[id as 'p1'] ?? [],
      promote,
      canProcess: () => ({ ok: true }),
    });
    await mgr.requestProcess('p1');
    expect(promote).toHaveBeenCalledTimes(1);
  });
});

// zeenha fork: a task in QA (ai_review) with a running agent keeps its parallel slot
describe('TaskQueueManager ai_review capacity', () => {
  beforeEach(() => { seq = 0; });

  function setupWithRunning(max: number, tasks: Task[], running: Set<string>) {
    const promote = vi.fn(async (taskId: string) => {
      const t = tasks.find((x) => x.id === taskId);
      if (t) t.status = 'in_progress' as Task['status'];
      return { success: true };
    });
    const mgr = new TaskQueueManager({
      getProjects: () => [makeProject('p1', max)],
      getTasks: () => tasks,
      promote,
      isRunning: (id) => running.has(id),
    });
    return { mgr, promote };
  }

  it('counts ai_review tasks whose agent is running toward the limit', async () => {
    const tasks = [makeTask('qa1', 'ai_review'), makeTask('qa2', 'ai_review'), makeTask('q1', 'queue')];
    const { mgr, promote } = setupWithRunning(2, tasks, new Set(['qa1', 'qa2']));
    await mgr.requestProcess('p1');
    expect(promote).not.toHaveBeenCalled();
    expect(mgr.getState('p1').inProgressCount).toBe(2);
    expect(mgr.getState('p1').reviewRunningTaskIds).toEqual(['qa1', 'qa2']);
  });

  it('reports only ai_review tasks whose agent is running', () => {
    const tasks = [makeTask('qa', 'ai_review'), makeTask('stale', 'ai_review'), makeTask('code', 'in_progress')];
    const { mgr } = setupWithRunning(3, tasks, new Set(['qa', 'code']));
    expect(mgr.getState('p1').reviewRunningTaskIds).toEqual(['qa']);
  });

  it('counts coding and QA together against one limit', async () => {
    const tasks = [makeTask('code', 'in_progress'), makeTask('qa', 'ai_review'), makeTask('q1', 'queue'), makeTask('q2', 'queue')];
    const { mgr, promote } = setupWithRunning(3, tasks, new Set(['code', 'qa']));
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['q1']);
  });

  it('does not count an ai_review task with no running agent', async () => {
    const tasks = [makeTask('stale', 'ai_review'), makeTask('q1', 'queue')];
    const { mgr, promote } = setupWithRunning(1, tasks, new Set());
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['q1']);
  });

  it('starts the next task once the QA agent exits', async () => {
    const tasks = [makeTask('qa', 'ai_review'), makeTask('q1', 'queue')];
    const running = new Set(['qa']);
    const { mgr, promote } = setupWithRunning(1, tasks, running);
    await mgr.requestProcess('p1');
    expect(promote).not.toHaveBeenCalled();
    running.delete('qa');
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['q1']);
  });

  it('ignores ai_review tasks when no isRunning dependency is given', async () => {
    const tasks = [makeTask('qa', 'ai_review'), makeTask('q1', 'queue')];
    const { mgr, promote } = setup([makeProject('p1', 1)], { p1: tasks });
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['q1']);
  });
});

// zeenha fork: an in_progress task left over from a previous app run, with no agent,
// does not hold a parallel slot
describe('TaskQueueManager idle in_progress capacity', () => {
  beforeEach(() => { seq = 0; });

  function setupWithSession(max: number, tasks: Task[], running: Set<string>, ranThisSession: Set<string>) {
    const promote = vi.fn(async (taskId: string) => {
      const t = tasks.find((x) => x.id === taskId);
      if (t) t.status = 'in_progress' as Task['status'];
      return { success: true };
    });
    const mgr = new TaskQueueManager({
      getProjects: () => [makeProject('p1', max)],
      getTasks: () => tasks,
      promote,
      isRunning: (id) => running.has(id),
      hasRunThisSession: (id) => ranThisSession.has(id),
    });
    return { mgr, promote };
  }

  it('does not count an in_progress task that has not run since the app started', async () => {
    const tasks = [makeTask('left', 'in_progress'), makeTask('q1', 'queue')];
    const { mgr, promote } = setupWithSession(1, tasks, new Set(), new Set());
    expect(mgr.getState('p1').idleInProgressTaskIds).toEqual(['left']);
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['q1']);
  });

  it('counts an in_progress task whose agent is running', async () => {
    const tasks = [makeTask('code', 'in_progress'), makeTask('q1', 'queue')];
    const { mgr, promote } = setupWithSession(1, tasks, new Set(['code']), new Set(['code']));
    await mgr.requestProcess('p1');
    expect(promote).not.toHaveBeenCalled();
    expect(mgr.getState('p1').idleInProgressTaskIds).toEqual([]);
  });

  it('counts an in_progress task between agents if it ran this session', async () => {
    const tasks = [makeTask('handoff', 'in_progress'), makeTask('q1', 'queue')];
    const { mgr, promote } = setupWithSession(1, tasks, new Set(), new Set(['handoff']));
    await mgr.requestProcess('p1');
    expect(promote).not.toHaveBeenCalled();
  });

  it('counts a task it just promoted before its agent starts', async () => {
    const tasks = [makeTask('q1', 'queue'), makeTask('q2', 'queue')];
    const { mgr, promote } = setupWithSession(1, tasks, new Set(), new Set());
    await mgr.requestProcess('p1');
    expect(promotedOrder(promote)).toEqual(['q1']);
    expect(mgr.getState('p1').inProgressCount).toBe(1);
  });

  it('counts every in_progress task when no hasRunThisSession dependency is given', async () => {
    const tasks = [makeTask('left', 'in_progress'), makeTask('q1', 'queue')];
    const promote = vi.fn(async () => ({ success: true }));
    const mgr = new TaskQueueManager({
      getProjects: () => [makeProject('p1', 1)],
      getTasks: () => tasks,
      promote,
      isRunning: () => false,
    });
    await mgr.requestProcess('p1');
    expect(promote).not.toHaveBeenCalled();
  });


  // zeenha fork: tasks 488 and 489 named the same page and ran together.
  describe('running tasks that touch the same files', () => {
    const withFiles = (id: string, status: string, files: string[], metadata: Task['metadata'] = {}): Task => ({
      ...makeTask(id, status),
      metadata: { affectedFiles: files, ...metadata },
    });

    it('skips an overlapping task, starts the next one, and starts the first once the slot frees', async () => {
      const running = withFiles('running', 'in_progress', ['page.vue']);
      const tasks = [running, withFiles('same-page', 'queue', ['page.vue']), withFiles('other-page', 'queue', ['other.vue'])];
      const { mgr, promote } = setup([makeProject('p1', 3)], { p1: tasks });
      await mgr.requestProcess('p1');
      expect(promotedOrder(promote)).toEqual(['other-page']);
      expect(mgr.getState('p1').skippedTaskIds).toEqual([]);

      running.status = 'done';
      await mgr.onTaskStatusChanged('running', 'done', 'p1');
      expect(promotedOrder(promote)).toEqual(['other-page', 'same-page']);
    });

    it('never starts two overlapping tasks in one pass, even before a promotion reaches disk', async () => {
      const tasks = [withFiles('a', 'queue', ['page.vue']), withFiles('b', 'queue', ['page.vue'])];
      const { mgr, promote } = setup([makeProject('p1', 3)], { p1: tasks });
      promote.mockImplementation(async () => ({ success: true })); // status stays 'queue'
      await mgr.requestProcess('p1');
      expect(promotedOrder(promote)).toEqual(['a']);
    });

    it('compares planned files too, and lets unknown files and "Stop waiting" through', async () => {
      const running = makeTask('running', 'in_progress');
      running.subtasks = [{ id: 's', title: 's', description: '', status: 'pending', files: ['./page.vue'] }];
      const tasks = [
        running,
        withFiles('same-page', 'queue', ['page.vue']),
        makeTask('unknown', 'queue'),
        withFiles('forced', 'queue', ['page.vue'], { allowFileOverlap: true }),
      ];
      const { mgr, promote } = setup([makeProject('p1', 5)], { p1: tasks });
      await mgr.requestProcess('p1');
      expect(promotedOrder(promote)).toEqual(['unknown', 'forced']);
    });

    it('counts an ai_review task only while its agent runs', async () => {
      const tasks = [withFiles('review', 'ai_review', ['page.vue']), withFiles('q', 'queue', ['page.vue'])];
      const promote = vi.fn(async () => ({ success: false }));
      let agentRunning = true;
      const mgr = new TaskQueueManager({
        getProjects: () => [makeProject('p1', 3)],
        getTasks: () => tasks,
        promote,
        isRunning: (id) => id === 'review' && agentRunning,
      });
      await mgr.requestProcess('p1');
      expect(promote).not.toHaveBeenCalled();
      agentRunning = false;
      await mgr.requestProcess('p1');
      expect(promote).toHaveBeenCalledWith('q', 'p1');
    });
  });

  // Of 24 reviewed tasks merged together, 5 merges conflicted with an earlier one.
  describe('finished tasks that are not merged yet', () => {
    const withFiles = (id: string, status: string, files: string[], extra: Partial<Task> = {}): Task =>
      ({ ...makeTask(id, status), metadata: { affectedFiles: files }, ...extra }) as Task;

    it('waits for the merge, starts other tasks meanwhile, and says why', async () => {
      const review = withFiles('review', 'human_review', ['Refund.php'], { reviewReason: 'completed' });
      const tasks = [review, withFiles('same', 'queue', ['Refund.php']), withFiles('other', 'queue', ['Other.php'])];
      const { mgr, promote } = setup([makeProject('p1', 3)], { p1: tasks });
      await mgr.requestProcess('p1');
      expect(promotedOrder(promote)).toEqual(['other']);
      expect(mgr.getQueueDiagnostics('p1', { kind: 'desktop', label: 'x' }).tasks[0]).toMatchObject({
        taskId: 'same', primary: 'unmerged_overlap', overlapsWith: { taskId: 'review' },
      });

      review.status = 'done';
      await mgr.onTaskStatusChanged('review', 'done', 'p1');
      expect(promotedOrder(promote)).toEqual(['other', 'same']);
    });

    it('does not wait for shared guides and translations, stopped or archived work, or after "Stop waiting"', async () => {
      const files = ['docs/register.md', 'src/locales/en/pos.json'];
      const forced = withFiles('forced', 'queue', ['Refund.php']);
      forced.metadata = { ...forced.metadata, allowFileOverlap: true };
      const archived = withFiles('archived', 'human_review', ['B.php'], { reviewReason: 'completed' });
      archived.metadata = { ...archived.metadata, archivedAt: '2026-01-01' };
      const tasks = [
        withFiles('review', 'human_review', ['Refund.php', ...files], { reviewReason: 'completed' }),
        withFiles('stopped', 'human_review', ['A.php'], { reviewReason: 'stopped' }),
        archived,
        withFiles('docs', 'queue', files),
        withFiles('a', 'queue', ['A.php']),
        withFiles('b', 'queue', ['B.php']),
        forced,
      ];
      const { mgr, promote } = setup([makeProject('p1', 9)], { p1: tasks });
      await mgr.requestProcess('p1');
      expect(promotedOrder(promote).sort()).toEqual(['a', 'b', 'docs', 'forced']);
    });
  });
});

// zeenha fork: tasks used to stay where they were when the app closed or an account ran out
describe('TaskQueueManager automatic resume', () => {
  const MIN = 60_000;
  let tasks: Task[];
  let running: Set<string>;
  let ran: Set<string>;
  let capacity: NonNullable<TaskQueueDeps['checkCapacity']>;
  let mgr: TaskQueueManager;
  let promote: ReturnType<typeof vi.fn<TaskQueueDeps['promote']>>;

  beforeEach(() => {
    seq = 0;
    vi.useFakeTimers();
    running = new Set();
    ran = new Set();
    capacity = async () => ({ ok: true });
  });
  afterEach(() => {
    mgr.dispose();
    vi.useRealTimers();
  });

  function start(max: number, list: Task[], extra: Partial<TaskQueueDeps> = {}) {
    tasks = list;
    promote = vi.fn(async (id: string) => {
      const t = tasks.find((x) => x.id === id) as Task;
      if (t.status !== 'ai_review') t.status = 'in_progress';
      t.reviewReason = undefined;
      running.add(id);
      ran.add(id);
      return { success: true };
    });
    mgr = new TaskQueueManager({
      getProjects: () => [makeProject('p1', max)],
      getTasks: () => tasks,
      promote,
      isRunning: (id) => running.has(id),
      hasRunThisSession: (id) => ran.has(id),
      checkCapacity: (projectId, task) => capacity(projectId, task),
      autoResume: true,
      ...extra,
    });
    return mgr.requestProcess('p1');
  }
  const paused = (id: string, reviewReason: Task['reviewReason'] = 'account_required') =>
    ({ ...makeTask(id, 'human_review'), reviewReason }) as Task;
  /** The task's agent stops because no account can be used. */
  const pauseAgain = (id: string) => {
    const t = tasks.find((x) => x.id === id) as Task;
    Object.assign(t, { status: 'human_review', reviewReason: 'account_required' });
    running.delete(id);
    return mgr.onTaskStatusChanged(id, 'human_review', 'p1', { reason: 'no account' });
  };

  it('continues tasks cut off by closing the app before queued ones, within the limit', async () => {
    await start(2, [makeTask('q', 'queue'), makeTask('coding', 'in_progress'), makeTask('qa', 'ai_review')]);
    expect(promotedOrder(promote)).toEqual(['coding', 'qa']);
    expect(mgr.getState('p1').inProgressCount).toBe(2);
  });

  it('counts a resumed review before its agent starts, and resumes it once', async () => {
    const slow = vi.fn(async () => ({ success: true }));
    await start(1, [makeTask('qa', 'ai_review'), makeTask('q', 'queue')], { promote: slow });
    await mgr.requestProcess('p1');
    expect(promotedOrder(slow)).toEqual(['qa']);
  });

  it('leaves tasks the user stopped, or that wait for the user, alone', async () => {
    await start(9, [paused('stopped', 'stopped'), paused('plan', 'plan_review'), paused('budget', 'token_budget'),
      paused('done', 'completed'), { ...makeTask('failed', 'error'), failureReason: 'Tests failed' } as Task,
      { ...makeTask('asks', 'error'), failureReason: 'Waiting for your decision: Which rate limit should the export route have?' } as Task]);
    expect(promote).not.toHaveBeenCalled();
  });

  it('does not take a task that is just being started by hand for a leftover', async () => {
    await start(3, []);
    tasks.push(makeTask('starting', 'in_progress'));
    await mgr.requestProcess('p1');
    expect(promote).not.toHaveBeenCalled();
  });

  it('does not resume without autoResume (daemon)', async () => {
    await start(3, [makeTask('coding', 'in_progress'), paused('p')], { autoResume: false });
    expect(promote).not.toHaveBeenCalled();
  });

  it('resumes paused and rate limited tasks once their account is usable, without holding up others', async () => {
    let limited = true;
    capacity = async (_p, t) => (limited && t.id !== 'q' ? { ok: false, reason: 'limited', retryAt: Date.now() + 10 * MIN } : { ok: true });
    await start(3, [paused('p'), { ...makeTask('429', 'error'), failureReason: 'Rate limit reached' } as Task, makeTask('q', 'queue')]);
    expect(promotedOrder(promote)).toEqual(['q']);
    limited = false;
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(promotedOrder(promote)).toEqual(['q', 'p', '429']);
  });

  it('spaces out resumes of a task that keeps pausing, and gives up in the end', async () => {
    await start(1, [paused('p')]);
    expect(promote).toHaveBeenCalledTimes(1);
    await pauseAgain('p');
    await vi.advanceTimersByTimeAsync(1.5 * MIN);
    expect(promote).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(promote).toHaveBeenCalledTimes(2);

    for (let i = 0; i < 30; i++) {
      // Reaching QA before it pauses again must not start the count over.
      await mgr.onTaskStatusChanged('p', 'ai_review', 'p1');
      await pauseAgain('p');
      await vi.advanceTimersByTimeAsync(90 * MIN);
    }
    expect(promote).toHaveBeenCalledTimes(MAX_AUTO_RESUMES);
  });

  it('tries a leftover again later when it could not start', async () => {
    const failing = vi.fn(async () => ({ success: false, error: 'no auth' }));
    await start(1, [makeTask('coding', 'in_progress')], { promote: failing });
    expect(failing).toHaveBeenCalledTimes(1);
    await mgr.requestProcess('p1');
    expect(failing).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3 * MIN);
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('waits for a running task that changes the same files', async () => {
    const files = (t: Task) => ({ ...t, metadata: { affectedFiles: ['a.ts'] } }) as Task;
    await start(3, [files(makeTask('coding', 'in_progress')), files(paused('p'))]);
    expect(promotedOrder(promote)).toEqual(['coding']);
  });
});

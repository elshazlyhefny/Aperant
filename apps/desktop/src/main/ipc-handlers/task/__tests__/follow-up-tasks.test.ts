import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project, Task, TaskMetadata } from '../../../../shared/types';

const { tasks, createTaskSpec, persistPlanStatus } = vi.hoisted(() => ({
  persistPlanStatus: vi.fn(),
  tasks: [] as Array<Record<string, unknown>>,
  createTaskSpec: vi.fn(),
}));
vi.mock('../../../project-store', () => ({ projectStore: { getTasks: () => tasks, invalidateTasksCache: () => {} } }));
vi.mock('../create-task', () => ({ createTaskSpec }));
vi.mock('../plan-file-utils', async (original) => ({ ...(await original<typeof import('../plan-file-utils')>()), persistPlanStatus }));

import { appLogPort } from '../../../log-port';
import { createFollowUpTasks } from '../follow-up-tasks';

const SPEC = '487-catalogue';
let root: string;
let project: Project;
const parent = { id: SPEC, specId: SPEC, title: 'Fix catalogue JSON-LD', description: '', metadata: { baseBranch: 'main' } } as unknown as Task;
const zeroSegment = {
  title: 'Keep the "0" segment in catalogue URLs',
  description: 'array_filter() without a callback drops "0", so /products/0 emits a list.',
  location: 'backend/app/Seo/Graph.php:120-124',
  suggested_fix: 'Filter on an empty string only.',
};

function writeSignoff(signoff: unknown, base = root): void {
  const dir = path.join(base, '.auto-claude', 'specs', SPEC);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'implementation_plan.json'), JSON.stringify({ qa_signoff: signoff }));
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'follow-ups-'));
  project = { id: 'p1', path: root, autoBuildPath: '.auto-claude' } as Project;
  tasks.length = 0;
  tasks.push(parent as unknown as Record<string, unknown>);
  createTaskSpec.mockReset();
  createTaskSpec.mockImplementation(async (_p: string, title: string, description: string, metadata: TaskMetadata) => {
    const task = { id: `${500 + tasks.length}-new`, title, description, metadata };
    tasks.push(task);
    return { success: true, data: task };
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('createFollowUpTasks', () => {
  it('creates one backlog task per kind of known issue, tied to the reviewed task', async () => {
    writeSignoff({ status: 'approved', follow_ups: [zeroSegment, { kind: 'bug', title: 'Show an error when the export fails' }] });

    expect(await createFollowUpTasks(project, parent)).toHaveLength(2);
    // Decisions come after bugs.
    createTaskSpec.mock.calls.reverse();

    const [projectId, title, description, metadata] = createTaskSpec.mock.calls[0];
    expect([projectId, title]).toEqual(['p1', zeroSegment.title]);
    expect(description).toContain('Filter on an empty string only.');
    expect(description).toContain(SPEC);
    expect(metadata).toMatchObject({
      sourceType: 'follow_up',
      followUpOf: SPEC,
      taskDependencies: [SPEC],
      affectedFiles: ['backend/app/Seo/Graph.php'],
      baseBranch: 'main',
    });
  });

  it('logs a follow-up about a disabled area instead of creating a task', async () => {
    writeFileSync(path.join(root, '.aperant.json'), JSON.stringify({
      disabledAreas: [{ name: 'Error reporting', keywords: ['Sentry'], paths: ['src/report'] }],
    }));
    const info = vi.spyOn(appLogPort, 'info');
    writeSignoff({ status: 'approved', follow_ups: [
      { kind: 'cleanup', title: 'Rename the Sentry helper' },
      { kind: 'bug', title: 'Mask the user name', location: 'src/report/send.ts:10' },
      { kind: 'bug', title: 'Close the file', description: 'Sentry shows it', location: 'src/report/send.ts:10, src/app.ts:3' },
    ] });

    expect(await createFollowUpTasks(project, parent)).toHaveLength(1);

    expect(createTaskSpec.mock.calls[0][1]).toBe('Close the file');
    const skipped = info.mock.calls.map(([line]) => line).filter((line) => String(line).includes('disabled area'));
    expect(skipped).toEqual([
      `[QA follow-ups] ${SPEC}: "Rename the Sentry helper" is about a disabled area (Error reporting); skipped`,
      `[QA follow-ups] ${SPEC}: "Mask the user name" is about a disabled area (Error reporting); skipped`,
    ]);
    info.mockRestore();
  });

  it('does not create them again when the same task is reviewed again', async () => {
    writeSignoff({ status: 'approved', follow_ups: [zeroSegment] });
    await createFollowUpTasks(project, parent);
    expect(await createFollowUpTasks(project, parent)).toEqual([]);
    expect(createTaskSpec).toHaveBeenCalledTimes(1);
  });

  it('skips an issue another task already describes, also when two reviews finish together', async () => {
    const other = { ...parent, id: '488-offer', specId: '488-offer' } as Task;
    writeSignoff({ status: 'approved', follow_ups: [zeroSegment] });
    mkdirSync(path.join(root, '.auto-claude', 'specs', '488-offer'), { recursive: true });
    writeFileSync(
      path.join(root, '.auto-claude', 'specs', '488-offer', 'implementation_plan.json'),
      JSON.stringify({ qa_signoff: { status: 'approved', follow_ups: [{ title: zeroSegment.title, description: zeroSegment.description, location: zeroSegment.location }] } }),
    );
    // The first created task carries the full description, so compare on the plain one.
    createTaskSpec.mockImplementation(async (_p: string, title: string, _d: string, metadata: TaskMetadata) => {
      const task = { id: `${500 + tasks.length}-new`, title, description: zeroSegment.description, metadata };
      tasks.push(task);
      return { success: true, data: task };
    });
    const results = await Promise.all([createFollowUpTasks(project, parent), createFollowUpTasks(project, other)]);
    expect(results.flat()).toHaveLength(1);
  });

  // Two reviews describing one failing test in their own words.
  const failingTest = [
    {
      title: 'Fix the failing runner contract test on the base branch',
      description: "RunnerContractTest::test_scripts_sync_before_tests fails on the base commit. It looks for the string 'npm run unit' in scripts/run-tests.sh, which now calls npm with an argument array. indexOf returns -1 and the order assertion fails.",
    },
    {
      title: 'Correct the RunnerContractTest script assertion',
      description: "RunnerContractTest::test_scripts_sync_before_tests fails on main: it expects the literal 'npm run unit' in scripts/run-tests.sh, but the script now calls npm with an argument array. The full suite therefore has one failure.",
    },
  ];
  const reviewOf = (specId: string, followUps: unknown[]) => {
    const dir = path.join(root, '.auto-claude', 'specs', specId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'implementation_plan.json'), JSON.stringify({ qa_signoff: { status: 'approved', follow_ups: followUps } }));
    return { ...parent, id: specId, specId, title: `Task ${specId}` } as Task;
  };

  it('skips the same issue reported by another review in other words', async () => {
    expect(await createFollowUpTasks(project, reviewOf('490-a', [failingTest[0]]))).toHaveLength(1);
    expect(await createFollowUpTasks(project, reviewOf('492-b', [failingTest[1]]))).toEqual([]);
  });

  it('reports the issue again once the task for it is Done', async () => {
    await createFollowUpTasks(project, reviewOf('490-a', [failingTest[0]]));
    tasks[tasks.length - 1].status = 'done';
    expect(await createFollowUpTasks(project, reviewOf('492-b', [failingTest[1]]))).toHaveLength(1);
  });

  it('keeps similar entries of one review, and different issues in the same code', async () => {
    expect(await createFollowUpTasks(project, reviewOf('490-a', failingTest))).toHaveLength(1);
    const { title, description } = tasks[tasks.length - 1];
    expect(title).toBe(`${failingTest[0].title} (+1 more)`);
    expect(description).toContain(`## 1. ${failingTest[0].title}`);
    expect(description).toContain(`## 2. ${failingTest[1].title}`);
    const exportIssues = [
      { title: 'Add the total to the report.exported event', description: 'When a report is exported in parts, report.exported does not say how many rows it holds (report.created does, as row_count).' },
      { title: 'Name the archive path in the export guide', description: 'The guide says report.exported is sent by exportOnce() and exportAll() but omits exportArchive(), which sends row_count too.' },
    ];
    expect(await createFollowUpTasks(project, reviewOf('496-c', [exportIssues[0]]))).toHaveLength(1);
    expect(await createFollowUpTasks(project, reviewOf('497-d', [exportIssues[1]]))).toHaveLength(1);
  });

  it('ignores a rejected review, malformed entries and a plan without follow-ups', async () => {
    writeSignoff({ status: 'rejected', follow_ups: [zeroSegment] });
    expect(await createFollowUpTasks(project, parent)).toEqual([]);
    writeSignoff({ status: 'approved', follow_ups: ['text', null, { description: 'no title' }] });
    expect(await createFollowUpTasks(project, parent)).toEqual([]);
    writeSignoff({ status: 'approved' });
    expect(await createFollowUpTasks(project, parent)).toEqual([]);
    expect(createTaskSpec).not.toHaveBeenCalled();
  });

  it('reads the worktree plan first, where the reviewer wrote the verdict', async () => {
    writeSignoff({ status: 'approved', follow_ups: [] });
    writeSignoff({ status: 'approved', follow_ups: [zeroSegment] }, path.join(root, '.auto-claude', 'worktrees', 'tasks', SPEC));
    expect(await createFollowUpTasks(project, parent)).toHaveLength(1);
  });

  it('keeps going when one task cannot be created', async () => {
    writeSignoff({ status: 'approved', follow_ups: [zeroSegment, { kind: 'bug', title: 'Show an error when the export fails' }] });
    createTaskSpec.mockResolvedValueOnce({ success: false, error: 'disk full' });
    expect(await createFollowUpTasks(project, parent)).toHaveLength(1);
  });

  describe('by kind', () => {
    const queued = vi.fn();
    const withAutoQueue = () => ({ ...project, settings: { autoQueueFollowUps: true } }) as Project;
    const cleanup = (title: string) => ({ kind: 'cleanup', title, description: `Comment about ${title}.` });
    const specFile = (id: string, name: string) => path.join(root, '.auto-claude', 'specs', id, name);
    const readSpec = (id: string, name: string) => JSON.parse(readFileSync(specFile(id, name), 'utf-8'));

    beforeEach(() => {
      queued.mockReset();
      persistPlanStatus.mockReset();
      persistPlanStatus.mockImplementation(async (file: string, status: string) => queued(path.basename(path.dirname(file)), status));
      createTaskSpec.mockImplementation(async (_p: string, title: string, description: string, metadata: TaskMetadata) => {
        const id = `${500 + tasks.length}-new`;
        const task = { id, specId: id, title, description, metadata, status: 'backlog' };
        mkdirSync(path.dirname(specFile(id, 'x')), { recursive: true });
        writeFileSync(specFile(id, 'implementation_plan.json'), JSON.stringify({ description, status: 'pending' }));
        writeFileSync(specFile(id, 'requirements.json'), JSON.stringify({ task_description: description }));
        writeFileSync(specFile(id, 'task_metadata.json'), JSON.stringify(metadata));
        tasks.push(task);
        return { success: true, data: task };
      });
    });

    it('queues a bug only when the project asks for it', async () => {
      const bug = { ...zeroSegment, kind: 'bug' };
      await createFollowUpTasks(project, reviewOf('490-a', [bug]));
      expect(queued).not.toHaveBeenCalled();
      const [id] = await createFollowUpTasks(withAutoQueue(), reviewOf('491-b', [{ ...bug, title: 'Lock the row', description: 'Two sales can take one seat.', location: 'src/Sale.php:9' }]));
      expect(queued).toHaveBeenCalledExactlyOnceWith(id, 'queue');
    });

    it('leaves decisions, unknown kinds and long chains for a person', async () => {
      const auto = withAutoQueue();
      await createFollowUpTasks(auto, reviewOf('490-a', [{ kind: 'decision', title: 'Choose who pays the fee' }, { title: 'No kind given' }]));
      const second = { ...reviewOf('491-b', [{ kind: 'bug', title: 'Third in a row' }]), metadata: { sourceType: 'follow_up', followUpDepth: 2 } } as Task;
      const [id] = await createFollowUpTasks(auto, second);
      expect(tasks.find((t) => t.id === id)?.metadata).toMatchObject({ followUpDepth: 3 });
      expect(queued).not.toHaveBeenCalled();
    });

    it('collects cleanups of several reviews in one task that waits for all of them', async () => {
      const [id] = await createFollowUpTasks(withAutoQueue(), reviewOf('490-a', [cleanup('old engine name')]));
      Object.assign(tasks.at(-1) as object, { description: readSpec(id, 'implementation_plan.json').description });
      expect(await createFollowUpTasks(withAutoQueue(), reviewOf('491-b', [cleanup('stale line number')]))).toEqual([]);

      expect(createTaskSpec).toHaveBeenCalledTimes(1);
      const { description } = readSpec(id, 'implementation_plan.json');
      expect(description).toContain('## 1. old engine name');
      expect(description).toContain('## 2. stale line number');
      expect(readSpec(id, 'requirements.json').task_description).toBe(description);
      expect(readSpec(id, 'task_metadata.json').taskDependencies).toEqual(['490-a', '491-b']);
      expect(queued).not.toHaveBeenCalled();
    });

    // Four deadlocks in one refund path used to become four tasks that change the same files.
    const deadlock = (title: string, location: string) => ({ kind: 'decision', title, description: `${title} against the till.`, location });

    it('puts the bugs of one review in one task, and its decisions in another', async () => {
      const review = [
        { kind: 'bug', title: 'Import the expense dialog', description: 'It never renders.', location: 'pages/[tenant]/expenses.vue:212' },
        deadlock('Order refund', 'app/RefundTicket.php:734'),
        { kind: 'bug', title: 'Import the trial button', description: 'It never renders.', location: 'components/Upgrade.vue:13, components/Upgrade.vue:36, components/Plan.vue:73' },
        deadlock('Order expiry', 'app/ExpireOrder.php:67 (handle)'),
      ];
      const [bugs, decisions] = await createFollowUpTasks(withAutoQueue(), reviewOf('607-a', review));
      expect(createTaskSpec).toHaveBeenCalledTimes(2);
      expect(readSpec(bugs, 'task_metadata.json')).toMatchObject({
        followUpKind: 'bug',
        affectedFiles: ['pages/[tenant]/expenses.vue', 'components/Upgrade.vue', 'components/Plan.vue'],
      });
      expect(readSpec(decisions, 'task_metadata.json')).toMatchObject({
        followUpKind: 'decision',
        affectedFiles: ['app/RefundTicket.php', 'app/ExpireOrder.php'],
      });
      expect(queued).toHaveBeenCalledExactlyOnceWith(bugs, 'queue');
      // Reviewed again: every item is recognised inside the two tasks.
      expect(await createFollowUpTasks(withAutoQueue(), reviewOf('607-a', review))).toEqual([]);
    });

    it('splits a long list, so one task does not grow without end', async () => {
      const many = Array.from({ length: 7 }, (_, i) => ({ kind: 'bug', title: `Problem number ${i}` }));
      expect(await createFollowUpTasks(project, reviewOf('607-a', many))).toHaveLength(2);
    });

    it('adds an issue in the same file to the open task of an earlier review', async () => {
      const [id] = await createFollowUpTasks(project, reviewOf('610-a', [deadlock('Order refund', 'app/RefundTicket.php:734')]));
      const review = [deadlock('Closed shift', 'app/RefundTicket.php:271; app/Shift.php:4')];
      expect(await createFollowUpTasks(project, reviewOf('611-b', review))).toEqual([]);

      const plan = readSpec(id, 'implementation_plan.json');
      expect(plan.feature).toBe('Order refund (+1 more)');
      expect(plan.description).toMatch(/^Order refund against the till\.[\s\S]*\n\n## 2\. Closed shift\n/);
      expect(readSpec(id, 'requirements.json').task_description).toBe(plan.description);
      expect(readSpec(id, 'task_metadata.json')).toMatchObject({
        taskDependencies: ['610-a', '611-b'],
        affectedFiles: ['app/RefundTicket.php', 'app/Shift.php'],
      });
      // The board now shows the joined task; the same review does not add it again.
      Object.assign(tasks.find((t) => t.id === id) as object, { description: plan.description, metadata: readSpec(id, 'task_metadata.json') });
      expect(await createFollowUpTasks(project, reviewOf('611-b', review))).toEqual([]);
      expect(readSpec(id, 'implementation_plan.json').description).toBe(plan.description);
    });

    it('does not join a started task, another kind, or one that shares only a guide', async () => {
      const at = (location: string, kind = 'decision') => [{ ...deadlock(`Issue in ${location} ${kind}`, location), kind }];
      await createFollowUpTasks(project, reviewOf('1-a', at('docs/register.md:3')));
      expect(await createFollowUpTasks(project, reviewOf('2-b', [{ kind: 'decision', title: 'Name the export', location: 'docs/register.md:90' }]))).toHaveLength(1);
      const [open] = await createFollowUpTasks(project, reviewOf('3-c', [{ kind: 'decision', title: 'Choose a seat rule', location: 'app/Seat.php:1' }]));
      expect(await createFollowUpTasks(project, reviewOf('4-d', [{ kind: 'bug', title: 'Lock seats', location: 'app/Seat.php:1' }]))).toHaveLength(1);
      Object.assign(tasks.find((t) => t.id === open) as object, { status: 'in_progress' });
      expect(await createFollowUpTasks(project, reviewOf('5-e', [{ kind: 'decision', title: 'Pick an owner', location: 'app/Seat.php:7' }]))).toHaveLength(1);
    });

    it('starts a new cleanup task when the open one was queued meanwhile', async () => {
      const [id] = await createFollowUpTasks(project, reviewOf('490-a', [cleanup('old engine name')]));
      writeFileSync(specFile(id, 'implementation_plan.json'), JSON.stringify({ description: 'x', status: 'queue' }));
      expect(await createFollowUpTasks(project, reviewOf('491-b', [cleanup('stale line number')]))).toHaveLength(1);
      expect(readSpec(id, 'implementation_plan.json').description).toBe('x');
    });
  });
});

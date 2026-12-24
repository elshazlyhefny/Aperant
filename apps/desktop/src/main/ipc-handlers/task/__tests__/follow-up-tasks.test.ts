import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project, Task, TaskMetadata } from '../../../../shared/types';

const { tasks, createTaskSpec } = vi.hoisted(() => ({
  tasks: [] as Array<Record<string, unknown>>,
  createTaskSpec: vi.fn(),
}));
vi.mock('../../../project-store', () => ({ projectStore: { getTasks: () => tasks } }));
vi.mock('../create-task', () => ({ createTaskSpec }));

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
  it('creates one backlog task per known issue, tied to the reviewed task', async () => {
    writeSignoff({ status: 'approved', follow_ups: [zeroSegment, { title: 'Show an error when the export fails' }] });

    expect(await createFollowUpTasks(project, parent)).toHaveLength(2);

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

  it('keeps similar entries of one review apart, and different issues in the same code', async () => {
    expect(await createFollowUpTasks(project, reviewOf('490-a', failingTest))).toHaveLength(2);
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
    writeSignoff({ status: 'approved', follow_ups: [zeroSegment, { title: 'Show an error when the export fails' }] });
    createTaskSpec.mockResolvedValueOnce({ success: false, error: 'disk full' });
    expect(await createFollowUpTasks(project, parent)).toHaveLength(1);
  });
});

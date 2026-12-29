import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, Task } from '../../../../shared/types';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => Promise<{ success: boolean; data?: unknown; error?: string }>>());
const state = vi.hoisted(() => ({ worktree: null as string | null, task: undefined as unknown, project: undefined as unknown }));

vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: never) => handlers.set(channel, fn) } }));
vi.mock('../../../app-logger', () => ({ appLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../../worktree-paths', () => ({ findTaskWorktree: () => state.worktree }));
vi.mock('../shared', () => ({ findTaskAndProject: () => ({ task: state.task, project: state.project }) }));

import { IPC_CHANNELS } from '../../../../shared/constants';
import { clearCompletionRecord, describeCompletionGaps, findCompletionGaps, gapsInPlan, registerCompletionGateHandlers } from '../completion-gate';

const plan = (statuses: string[], qa?: string) => ({
  phases: [{ subtasks: statuses.map((status, i) => ({ id: `s${i}`, title: `Step ${i}`, status })) }],
  ...(qa ? { qa_signoff: { status: qa } } : {}),
});

describe('gapsInPlan', () => {
  it('accepts a finished plan that QA approved', () => {
    expect(gapsInPlan(plan(['completed', 'completed'], 'approved'))).toBeNull();
    expect(gapsInPlan(plan(['completed'], 'passed'))).toBeNull();
  });

  it.each([
    ['task 222: four subtasks pending, no QA', plan(['completed', 'pending', 'pending', 'pending', 'pending']), 4, 'missing'],
    ['finished without QA', plan(['completed']), 0, 'missing'],
    ['QA rejected', plan(['completed'], 'rejected'), 0, 'not_approved'],
    ['QA approved but a subtask failed', plan(['completed', 'failed'], 'approved'), 1, 'approved'],
    ['no subtasks', { phases: [], qa_signoff: { status: 'approved' } }, 0, 'approved'],
    ['no plan', null, 0, 'missing'],
  ])('reports %s', (_name, value, unfinished, qa) => {
    const gaps = gapsInPlan(value);
    expect(gaps?.unfinishedSubtasks).toHaveLength(unfinished);
    expect(gaps?.qa).toBe(qa);
  });
});

describe('findCompletionGaps', () => {
  let root: string;
  let main: string;
  let worktreeSpec: string;
  const task = { id: 't', specId: '001-a' } as Task;
  let project: Project;
  const write = (dir: string, value: unknown) => writeFileSync(path.join(dir, 'implementation_plan.json'), JSON.stringify(value));
  const accept = (key: string) => handlers.get(IPC_CHANNELS.TASK_ACCEPT_INCOMPLETE)?.({}, 't', key);

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'completion-gate-'));
    main = path.join(root, '.auto-claude/specs/001-a');
    state.worktree = path.join(root, 'wt');
    worktreeSpec = path.join(state.worktree, '.auto-claude/specs/001-a');
    mkdirSync(main, { recursive: true });
    mkdirSync(worktreeSpec, { recursive: true });
    project = { id: 'p', path: root, autoBuildPath: '.auto-claude' } as Project;
    state.task = task;
    state.project = project;
    registerCompletionGateHandlers();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('reads the worktree plan, and still knows the result once the worktree is gone', () => {
    write(main, plan(['completed'])); // the main copy never gets qa_signoff
    write(worktreeSpec, plan(['completed'], 'approved'));
    expect(findCompletionGaps(task, project)).toBeNull();
    state.worktree = null;
    expect(findCompletionGaps(task, project)).toBeNull();
    clearCompletionRecord(task, project);
    expect(findCompletionGaps(task, project)?.qa).toBe('missing');
  });

  it('drops an earlier pass when new work in the worktree is not approved', () => {
    write(worktreeSpec, plan(['completed'], 'approved'));
    findCompletionGaps(task, project);
    write(worktreeSpec, plan(['completed'], 'rejected'));
    expect(findCompletionGaps(task, project)?.qa).toBe('not_approved');
    state.worktree = null;
    expect(findCompletionGaps(task, project)).not.toBeNull();
  });

  it('lets the user accept the gaps, and only those', async () => {
    write(worktreeSpec, plan(['completed', 'pending']));
    const gaps = findCompletionGaps(task, project);
    expect(await accept(gaps?.key ?? '')).toEqual({ success: true });
    expect(findCompletionGaps(task, project)).toBeNull();
    write(worktreeSpec, plan(['pending', 'pending']));
    expect(findCompletionGaps(task, project)?.unfinishedSubtasks).toHaveLength(2);
  });

  it('refuses an approval of gaps that are no longer the current ones', async () => {
    write(worktreeSpec, plan(['completed', 'pending']));
    expect((await accept('stale'))?.success).toBe(false);
    expect(existsSync(path.join(main, 'completion_check.json'))).toBe(false);
  });

  it('names what is missing', () => {
    write(worktreeSpec, plan(['completed', 'pending']));
    const gaps = findCompletionGaps(task, project);
    expect(gaps && describeCompletionGaps(gaps)).toContain('1 of 2 subtasks are not completed, and QA has not approved it');
  });
});

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Project, Task } from '../../shared/types';

vi.mock('../cli-tool-manager', () => ({ getToolPath: (tool: string) => tool }));

import { commitWasMergedInto, type MergedTaskSyncDeps, syncMergedTasks } from '../merged-task-sync';

const PR = 'https://github.com/o/r/pull/1';
const project = { id: 'p', path: '/p' } as Project;
const make = (over: Partial<Task>): Task => ({ id: '1-a', specId: '1-a', status: 'pr_created', metadata: { prUrl: PR }, ...over }) as Task;

function setup(task: Task, over: Partial<MergedTaskSyncDeps> = {}) {
  const markDone = vi.fn();
  const deps: MergedTaskSyncDeps = {
    listProjects: () => [project],
    listTasks: () => [task],
    isRunning: () => false,
    prState: async () => ({ state: 'OPEN' }),
    findWorktree: () => '/p/wt',
    hasUncommittedChanges: async () => false,
    baseBranch: async () => 'main',
    fetchBase: async () => true,
    branchTip: async () => 'tip',
    wasMergedInto: async () => false,
    mayComplete: () => true,
    markDone,
    ...over,
  };
  return { deps, markDone };
}
const review = make({ status: 'human_review', reviewReason: 'completed', metadata: {} });

describe('syncMergedTasks', () => {
  it('moves a task to Done when its pull request merged', async () => {
    const { deps, markDone } = setup(make({}), { prState: async () => ({ state: 'MERGED' }) });
    expect(await syncMergedTasks(deps)).toEqual(['1-a']);
    expect(markDone).toHaveBeenCalledOnce();
  });

  it('moves a reviewed task to Done when a batch landed its branch', async () => {
    const { deps } = setup(review, { wasMergedInto: async (_p, tip, ref) => tip === 'tip' && ref === 'refs/remotes/origin/main' });
    expect(await syncMergedTasks(deps)).toEqual(['1-a']);
  });

  const landed = { wasMergedInto: async () => true };
  it.each<[string, Task, Partial<MergedTaskSyncDeps>]>([
    ['nothing landed', make({}), {}],
    ['an agent is running', make({}), { ...landed, isRunning: () => true }],
    ['QA rejected it', make({ status: 'human_review', reviewReason: 'qa_rejected' }), landed],
    ['the base branch could not be fetched', review, { ...landed, fetchBase: async () => false }],
    ['the worktree has uncommitted work', review, { ...landed, hasUncommittedChanges: async () => true }],
    ['it has gaps the user has not accepted', make({}), { prState: async () => ({ state: 'MERGED' }), mayComplete: () => false }],
    ['a check throws', review, { branchTip: async () => { throw new Error('git'); } }],
  ])('leaves the task when %s', async (_why, task, over) => {
    const { deps, markDone } = setup(task, over);
    expect(await syncMergedTasks(deps)).toEqual([]);
    expect(markDone).not.toHaveBeenCalled();
  });
});

describe('commitWasMergedInto (real git)', () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf-8' }).trim();
  const commit = (message: string) => { git('commit', '-q', '--allow-empty', '-m', message); return git('rev-parse', 'HEAD'); };
  const sha: Record<string, string> = {};

  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'merged-sync-'));
    git('init', '-q', '-b', 'main');
    sha.start = commit('start');
    git('checkout', '-q', '-b', 'task');
    sha.task = commit('task work');
    git('checkout', '-q', '-b', 'open', 'main');
    sha.open = commit('not merged');
    // One batch branch merges the task, then main merges the batch.
    git('checkout', '-q', '-b', 'batch', 'main');
    git('merge', '-q', '--no-ff', '-m', 'merge task', 'task');
    git('checkout', '-q', 'main');
    sha.trunk = commit('trunk');
    git('merge', '-q', '--no-ff', '-m', 'merge batch', 'batch');
    sha.head = git('rev-parse', 'HEAD');
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it('sees a branch that landed inside a batch', async () => {
    expect(await commitWasMergedInto(repo, sha.task, 'main')).toBe(true);
  });

  it.each(['open', 'start', 'trunk', 'head'])('does not count %s, which is unmerged or on the base branch itself', async (name) => {
    expect(await commitWasMergedInto(repo, sha[name], 'main')).toBe(false);
  });
});

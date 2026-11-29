/**
 * zeenha fork: TASK_LIST_WORKTREES honours includeStats: false (the terminal
 * worktree picker) by skipping the rev-list and diff calls, while the default
 * and includeStats: true keep real counts. Identity must match on both paths.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../../../shared/constants';
import type { WorktreeListItem } from '../../../../shared/types';
import { registerWorktreeHandlers } from '../worktree-handlers';

const gitCalls = vi.hoisted(() => [] as string[][]);
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('util');
  const original = actual.execFile as unknown as Record<symbol, Function> & Function;
  const wrapped = ((...args: unknown[]) => {
    gitCalls.push(args[1] as string[]);
    return original(...args);
  }) as unknown as Record<symbol, Function>;
  wrapped[promisify.custom] = (...args: unknown[]) => {
    gitCalls.push(args[1] as string[]);
    return original[promisify.custom](...args);
  };
  return { ...actual, default: { ...actual, execFile: wrapped }, execFile: wrapped };
});

const handlers = vi.hoisted(() => new Map<string, Function>());
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: Function) => handlers.set(ch, fn), on: vi.fn() },
  BrowserWindow: class {},
  shell: { openPath: vi.fn() },
  app: { getPath: () => os.tmpdir(), isPackaged: false, on: vi.fn() },
}));

const ref = vi.hoisted(() => ({ path: '', worktrees: '' }));
vi.mock('../../../project-store', () => ({
  projectStore: {
    getProject: () => ({ id: 'p1', path: ref.path, autoBuildPath: '.auto-claude', settings: { mainBranch: 'main' } }),
    getTasks: () => [{ specId: '001-ok' }, { specId: '002-detached' }],
  },
}));
vi.mock('../../../worktree-paths', () => ({
  findTaskWorktree: () => null,
  getTaskWorktreeDir: () => ref.worktrees,
}));
vi.mock('../../../cli-tool-manager', () => ({ getToolPath: (tool: string) => tool }));
vi.mock('../../../ai/runners/github/pr-creator', () => ({
  createPR: vi.fn(),
  createMR: vi.fn(),
  createBitbucketPR: vi.fn(),
  suggestPRTitleForWorktree: vi.fn(async () => null),
}));
vi.mock('../../gitlab/utils', () => ({ getGitLabConfig: vi.fn(async () => null) }));
vi.mock('../../bitbucket/utils', () => ({ getBitbucketConfig: vi.fn(async () => null) }));

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
}

type ListResult = { success: boolean; data?: { worktrees: WorktreeListItem[] } };

function listWorktrees(options?: { includeStats?: boolean }) {
  registerWorktreeHandlers(() => null);
  const fn = handlers.get(IPC_CHANNELS.TASK_LIST_WORKTREES);
  if (!fn) throw new Error('TASK_LIST_WORKTREES handler was not registered');
  return (fn as (e: unknown, projectId: string, o?: { includeStats?: boolean }) => Promise<ListResult>)(
    {},
    'p1',
    options,
  );
}

const isStatsCall = (args: string[]) => args[0] === 'rev-list' || (args[0] === 'diff' && args.includes('--shortstat'));
const identity = ({ specName, path: p, branch, baseBranch, isOrphaned }: WorktreeListItem) => ({
  specName,
  path: p,
  branch,
  baseBranch,
  isOrphaned,
});
const byName = (items: WorktreeListItem[]) => [...items].sort((a, b) => a.specName.localeCompare(b.specName));

describe('TASK_LIST_WORKTREES includeStats (zeenha fork)', () => {
  beforeEach(() => {
    handlers.clear();
    gitCalls.length = 0;
    ref.path = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-list-stats-'));
    git(ref.path, 'init', '-q', '-b', 'main');
    git(ref.path, 'config', 'user.name', 'Test');
    git(ref.path, 'config', 'user.email', 'test@example.com');
    git(ref.path, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(ref.path, 'base.txt'), 'base\n');
    git(ref.path, 'add', '.');
    git(ref.path, 'commit', '-q', '-m', 'init');

    // Worktrees live inside the repository, like .auto-claude/worktrees/tasks.
    ref.worktrees = path.join(ref.path, '.auto-claude', 'worktrees', 'tasks');
    fs.mkdirSync(ref.worktrees, { recursive: true });

    // A healthy task worktree two commits ahead of main.
    const ok = path.join(ref.worktrees, '001-ok');
    git(ref.path, 'worktree', 'add', '-q', '-b', 'task/001-ok', ok);
    fs.writeFileSync(path.join(ok, 'a.txt'), '1\n2\n3\n');
    git(ok, 'add', 'a.txt');
    git(ok, 'commit', '-q', '-m', 'add a');
    fs.writeFileSync(path.join(ok, 'b.txt'), 'x\n');
    git(ok, 'add', 'b.txt');
    git(ok, 'commit', '-q', '-m', 'add b');

    // A detached HEAD worktree.
    git(ref.path, 'worktree', 'add', '-q', '--detach', path.join(ref.worktrees, '002-detached'));

    // A leftover folder with no .git link: git inside it would report the parent repo.
    fs.mkdirSync(path.join(ref.worktrees, '003-broken'));
    fs.writeFileSync(path.join(ref.worktrees, '003-broken', 'stray.txt'), 'stray\n');
  });

  afterEach(() => {
    fs.rmSync(ref.path, { recursive: true, force: true });
  });

  it('skips rev-list and diff --shortstat when includeStats is false', async () => {
    const result = await listWorktrees({ includeStats: false });

    expect(result.success).toBe(true);
    expect(gitCalls.filter(isStatsCall)).toEqual([]);
    for (const item of result.data?.worktrees ?? []) {
      expect(item.commitCount).toBeUndefined();
      expect(item.filesChanged).toBeUndefined();
      expect(item.additions).toBeUndefined();
      expect(item.deletions).toBeUndefined();
    }
  });

  it('returns real counts by default and with includeStats: true', async () => {
    for (const options of [undefined, { includeStats: true }]) {
      gitCalls.length = 0;
      handlers.clear();
      const result = await listWorktrees(options);

      expect(result.success).toBe(true);
      expect(gitCalls.some((a) => a[0] === 'rev-list')).toBe(true);
      expect(gitCalls.some((a) => a[0] === 'diff' && a.includes('--shortstat'))).toBe(true);
      const ok = result.data?.worktrees.find((w) => w.specName === '001-ok');
      expect(ok).toMatchObject({ commitCount: 2, filesChanged: 2, additions: 4, deletions: 0 });
    }
  });

  it('reports the same identity on both paths, including detached HEAD and a broken folder', async () => {
    const fast = byName((await listWorktrees({ includeStats: false })).data?.worktrees ?? []);
    handlers.clear();
    const full = byName((await listWorktrees()).data?.worktrees ?? []);

    expect(fast.map(identity)).toEqual(full.map(identity));
    expect(fast.map(identity)).toEqual([
      {
        specName: '001-ok',
        path: path.join(ref.worktrees, '001-ok'),
        branch: 'task/001-ok',
        baseBranch: 'main',
        isOrphaned: false,
      },
      {
        specName: '002-detached',
        path: path.join(ref.worktrees, '002-detached'),
        branch: 'HEAD',
        baseBranch: 'main',
        isOrphaned: false,
      },
      {
        specName: '003-broken',
        path: path.join(ref.worktrees, '003-broken'),
        branch: '',
        baseBranch: '',
        isOrphaned: true,
      },
    ]);
  });
});

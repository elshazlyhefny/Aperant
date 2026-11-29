/** zeenha fork: exercise the shared verification read path on a real task worktree. */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getIsolatedGitEnv } from '../../../utils/git-env';
import * as repoConfig from '../../worktree/project-repo-config';
import {
  computeVerificationConfigFingerprint,
  type VerificationEvidenceRecord,
  writeVerificationEvidence,
} from '../verification-evidence';
import { collectVerificationFacts, readTaskHead, resolveVerificationView } from '../verification-facts';

const commands = ['npm test'];
const baseBranch = 'main';
const baseRef = `refs/heads/${baseBranch}`;
const approved = JSON.stringify({ qa_signoff: { status: 'approved' } });

let root: string;
let projectPath: string;
let taskDir: string;
let worktreeSpecDir: string;
let mainSpecDir: string;
let taskHead: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...getIsolatedGitEnv(),
      GIT_OPTIONAL_LOCKS: '0',
      GIT_AUTHOR_NAME: 'Verification fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Verification fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
    },
  }).trim();
}

const view = (overrides?: Partial<Parameters<typeof resolveVerificationView>[0]>) =>
  resolveVerificationView({ worktreeSpecDir, mainSpecDir, taskDir, projectPath, baseBranch, ...overrides });

function makePassedRecord(): Extract<VerificationEvidenceRecord, { state: 'passed' }> {
  return {
    state: 'passed',
    schemaVersion: 1,
    runId: 'a3015839-1e01-4370-bbc8-d7de24bfc927',
    startedAt: '2026-11-28T12:00:00.000Z',
    finishedAt: '2026-11-28T12:05:00.000Z',
    taskHead,
    configFingerprint: computeVerificationConfigFingerprint({ commands, baseBranch }),
    commandCount: 1,
    testedTree: git(taskDir, 'rev-parse', 'HEAD^{tree}'),
    baseRef,
    baseCommit: git(taskDir, 'rev-parse', baseRef),
    fetchSucceeded: true,
    snapshot: true,
    dirtyAtRun: false,
    baseMode: 'fresh_contained',
    fallbackReason: null,
  };
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'verification-facts-')));
  projectPath = join(root, 'project');
  taskDir = join(root, 'task');
  git(root, 'init', '-q', '-b', baseBranch, projectPath);
  await writeFile(join(projectPath, 'tracked.txt'), 'committed content\n');
  git(projectPath, 'add', 'tracked.txt');
  git(projectPath, 'commit', '-q', '--no-gpg-sign', '-m', 'initial');
  git(projectPath, 'worktree', 'add', '-q', '-b', 'task', taskDir, baseRef);
  taskHead = git(taskDir, 'rev-parse', 'HEAD');
  const specPath = join('.auto-claude', 'specs', 'fixture');
  worktreeSpecDir = join(taskDir, specPath);
  mainSpecDir = join(projectPath, specPath);
  await Promise.all([mkdir(worktreeSpecDir, { recursive: true }), mkdir(mainSpecDir, { recursive: true })]);
  // The reader must get commands from the project, not the task checkout.
  await writeFile(join(projectPath, '.aperant.json'), JSON.stringify({ verifyCommands: commands }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('collectVerificationFacts', () => {
  it('reads committed HEAD and base in a clean task worktree', async () => {
    expect(await readTaskHead(taskDir)).toBe(taskHead);
    expect(await collectVerificationFacts({ taskDir, baseRef })).toEqual({
      taskHead,
      worktreeDirty: false,
      baseCommit: taskHead,
    });
  });

  it.each(['tracked.txt', 'untracked.txt'])('detects a change to %s', async (file) => {
    await writeFile(join(taskDir, file), 'not committed\n');
    expect(await collectVerificationFacts({ taskDir, baseRef })).toMatchObject({ taskHead, worktreeDirty: true });
  });

  it.each([false, true])('excludes spec files (gitignored: %s)', async (ignored) => {
    if (ignored) {
      await writeFile(join(taskDir, '.gitignore'), '.auto-claude/\n');
      git(taskDir, 'add', '.gitignore');
      git(taskDir, 'commit', '-q', '--no-gpg-sign', '-m', 'ignore specs');
    }
    await writeFile(join(worktreeSpecDir, 'implementation_plan.json'), approved);
    expect(git(taskDir, 'status', '--porcelain')).toBe(ignored ? '' : '?? .auto-claude/');
    expect(await collectVerificationFacts({ taskDir, baseRef })).toMatchObject({ worktreeDirty: false });
  });

  it.each([
    ['refs/remotes/origin/not-fetched', 'missing'],
    ['refs/heads/main~1', null],
    ['--help', null],
    [null, null],
  ] as const)('handles base ref %s conservatively', async (ref, expected) => {
    expect(await collectVerificationFacts({ taskDir, baseRef: ref })).toMatchObject({ baseCommit: expected });
  });

  it('returns unknown facts when the task directory does not exist', async () => {
    const absent = join(root, 'not-a-worktree');
    expect(await readTaskHead(absent)).toBeNull();
    expect(await collectVerificationFacts({ taskDir: absent, baseRef })).toEqual({
      taskHead: null,
      worktreeDirty: null,
      baseCommit: null,
    });
  });
});

describe('resolveVerificationView', () => {
  it('selects newer worktree evidence and uses its base ref and the project config', async () => {
    const newer = makePassedRecord();
    const older: VerificationEvidenceRecord = {
      ...newer,
      baseRef: 'refs/remotes/origin/old-base',
      startedAt: '2026-11-28T11:00:00.000Z',
    };
    await writeVerificationEvidence([worktreeSpecDir], newer);
    await writeVerificationEvidence([mainSpecDir], older);

    expect(await view()).toMatchObject({
      state: 'verified_fresh', reason: null, startedAt: newer.startedAt, baseRef,
    });
    expect(await view({ worktreeSpecDir: undefined })).toMatchObject({
      state: 'unavailable', reason: 'base_changed', startedAt: older.startedAt,
    });
    expect(await view({ baseBranch: 'other' })).toMatchObject({ state: 'unavailable', reason: 'config_changed' });
  });

  it('maps unexpected internal failures to unavailable/unknown', async () => {
    vi.spyOn(repoConfig, 'readProjectRepoConfig').mockImplementationOnce(() => {
      throw new Error('internal detail');
    });
    expect(await view()).toEqual({ state: 'unavailable', reason: 'unknown' });
  });

  it('uses a legacy approval from the main plan if the worktree plan is absent', async () => {
    expect(await view()).toEqual({ state: 'unavailable', reason: 'missing' });
    await writeFile(join(mainSpecDir, 'implementation_plan.json'), approved);
    expect(await view()).toEqual({ state: 'unavailable', reason: 'legacy' });
  });

  it('uses a legacy approval from the worktree plan before looking at main', async () => {
    await writeFile(join(worktreeSpecDir, 'implementation_plan.json'), approved);
    expect(await view()).toEqual({ state: 'unavailable', reason: 'legacy' });
  });

  it.each([
    ['not approved', '{}'],
    ['malformed', '{'],
    ['oversized', `${approved}${' '.repeat(1024 * 1024)}`],
  ])('does not borrow a main approval when the worktree plan is %s', async (_case, plan) => {
    await writeFile(join(mainSpecDir, 'implementation_plan.json'), approved);
    await writeFile(join(worktreeSpecDir, 'implementation_plan.json'), plan);
    expect(await view()).toEqual({ state: 'unavailable', reason: 'missing' });
  });

  it('leaves status, index, HEAD, and spec directory contents unchanged', async () => {
    await writeVerificationEvidence([worktreeSpecDir], makePassedRecord());
    await writeFile(join(worktreeSpecDir, 'implementation_plan.json'), approved);
    // Make git detect a changed stat without changing the file contents. A status
    // call with optional locks enabled could then refresh the on-disk index.
    await utimes(join(taskDir, 'tracked.txt'), 1, 1);
    const index = resolve(taskDir, git(taskDir, 'rev-parse', '--git-path', 'index'));
    const snapshot = async () => ({
      status: git(taskDir, 'status', '--porcelain'),
      staged: git(taskDir, 'ls-files', '-s'),
      head: git(taskDir, 'rev-parse', 'HEAD'),
      index: await readFile(index),
      worktreeFiles: await readdir(worktreeSpecDir),
      mainFiles: await readdir(mainSpecDir),
    });
    const before = await snapshot();
    expect(await view()).toMatchObject({ state: 'verified_fresh' });
    expect(await snapshot()).toEqual(before);
  });
});

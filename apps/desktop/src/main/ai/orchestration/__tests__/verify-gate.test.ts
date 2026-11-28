/**
 * zeenha fork: the QA verify gate, run against real git, because what it
 * proves is that a task merged with the latest base still passes its checks.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  computeVerificationConfigFingerprint,
  createEvidenceRecordingGate,
  readVerificationEvidence,
} from '../verification-evidence';
import {
  buildVerifyGateFixRequest,
  readVerifyTaskHead,
  runVerifyGate,
  type VerifyGateOptions,
} from '../verify-gate';

/** Several real git processes per test; generous for a loaded CI runner. */
const GIT_TIMEOUT_MS = 60_000;

let root: string;
let origin: string;
let project: string;
let worktree: string;

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function configure(repo: string): void {
  gitIn(repo, 'config', 'user.email', 't@example.com');
  gitIn(repo, 'config', 'user.name', 'Test');
  gitIn(repo, 'config', 'commit.gpgsign', 'false');
}

function commit(repo: string, file: string, content: string, message: string): void {
  writeFileSync(join(repo, file), content);
  gitIn(repo, 'add', file);
  gitIn(repo, 'commit', '-q', '-m', message);
}

/** A second clone that pushes new base commits, as another merged task would. */
function pushToBase(file: string, content: string): void {
  const other = join(root, 'other');
  if (!existsSync(other)) {
    gitIn(root, 'clone', '-q', origin, other);
    configure(other);
  }
  gitIn(other, 'pull', '-q', 'origin', 'main');
  commit(other, file, content, `base: ${file}`);
  gitIn(other, 'push', '-q', 'origin', 'main');
}

const gate = (commands: string[], extra: Partial<VerifyGateOptions> = {}) =>
  runVerifyGate({
    worktreePath: worktree,
    projectPath: project,
    baseBranch: 'main',
    commands,
    waitForLoad: async () => 'quiet',
    ...extra,
  });

const worktreeCount = () => gitIn(project, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'verify-gate-')));
  origin = join(root, 'origin.git');
  project = join(root, 'project');
  worktree = join(root, 'task');
  gitIn(root, 'init', '-q', '--bare', '-b', 'main', origin);
  gitIn(root, 'clone', '-q', origin, project);
  configure(project);
  gitIn(project, 'checkout', '-q', '-b', 'main');
  commit(project, 'shared.txt', 'one\n', 'initial');
  gitIn(project, 'push', '-q', '-u', 'origin', 'main');
  gitIn(project, 'worktree', 'add', '-q', '-b', 'task/001', worktree, 'main');
  commit(worktree, 'feature.txt', 'feature\n', 'task work');
}, GIT_TIMEOUT_MS);
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('runVerifyGate', { timeout: GIT_TIMEOUT_MS }, () => {
  it('is skipped when the project declares no commands', async () => {
    expect(await gate([])).toEqual({ status: 'skipped' });
    expect(await runVerifyGate({ worktreePath: worktree, projectPath: project, baseBranch: 'main', commands: undefined }))
      .toEqual({ status: 'skipped' });
  });

  // zeenha fork: commands run through sh or cmd.exe, so use node with
  // double quotes outside. Set exitCode so piped output can flush on failure.
  const PASSING = `node -e "process.exitCode = 0"`;
  const FAILING = `node -e "console.log('boom-output'); console.error('on-stderr'); process.exitCode = 3"`;
  const checkExists = (file: string, exists = true) =>
    `node -e "if (require('node:fs').existsSync('${file}') !== ${exists}) process.exitCode = 1"`;
  const WRITE_RAN_AFTER = `node -e "require('node:fs').writeFileSync(process.env.VERIFY_GATE_MARKER, '')"`;

  it('passes in a detached snapshot when the base is already contained', async () => {
    mkdirSync(join(worktree, '.auto-claude'));
    writeFileSync(join(worktree, '.auto-claude', 'task-log.json'), '{}');
    const checkDetached = `node -e "if (require('node:child_process').execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {encoding: 'utf8'}).trim() !== 'HEAD') process.exitCode = 1"`;
    const result = await gate([checkDetached, checkExists('feature.txt'), checkExists('.auto-claude', false)]);
    const baseCommit = gitIn(project, 'rev-parse', 'refs/remotes/origin/main^{commit}');
    expect(result).toEqual({
      status: 'passed', base: 'origin/main', baseMerged: true, notes: [],
      facts: {
        taskHead: gitIn(worktree, 'rev-parse', 'HEAD^{commit}'),
        testedTree: gitIn(worktree, 'rev-parse', 'HEAD^{tree}'),
        baseRef: 'refs/remotes/origin/main', baseCommit, fetchSucceeded: true, fetchedCommit: baseCommit,
        baseMode: 'fresh_contained', fallbackReason: null, dirtyAtRun: false, snapshot: true,
      },
    });
    expect(worktreeCount()).toBe(2);
  });

  it('does not test uncommitted edits even when they make the task worktree dirty', async () => {
    writeFileSync(join(worktree, 'feature.txt'), 'uncommitted\n');
    writeFileSync(join(worktree, 'untracked.txt'), 'not part of the snapshot');
    const result = await gate([
      `node -e "if (require('node:fs').readFileSync('feature.txt', 'utf8').trim() !== 'feature') process.exitCode = 1"`,
      checkExists('untracked.txt', false),
    ]);
    expect(result).toMatchObject({
      status: 'passed',
      facts: { snapshot: true, dirtyAtRun: true, testedTree: gitIn(worktree, 'rev-parse', 'HEAD^{tree}') },
    });
    expect(readFileSync(join(worktree, 'feature.txt'), 'utf-8')).toBe('uncommitted\n');
    expect(existsSync(join(worktree, 'untracked.txt'))).toBe(true);
  });

  it('stops at the first failing command and reports its output tail', async () => {
    const marker = join(root, 'ran-after');
    const result = await gate([PASSING, FAILING, WRITE_RAN_AFTER], { env: { ...process.env, VERIFY_GATE_MARKER: marker } });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed' || result.reason !== 'command_failed') throw new Error('expected command_failed');
    expect(result.command).toBe(FAILING);
    expect(result.outputTail).toContain('boom-output');
    expect(result.outputTail).toContain('on-stderr');
    expect(result.failedCommandIndex).toBe(1);
    expect(result.facts).toMatchObject({ snapshot: true, baseMode: 'fresh_contained' });
    expect(existsSync(marker)).toBe(false);
  });

  it('keeps only the last 4000 characters of output', async () => {
    const result = await gate([`node -e "for (let i = 0; i < 2000; i++) console.log('line-' + i); process.exitCode = 1"`]);
    if (result.status !== 'failed' || result.reason !== 'command_failed') throw new Error('expected command_failed');
    expect(result.outputTail.length).toBeLessThanOrEqual(4000);
    expect(result.outputTail).toContain('line-1999');
    expect(result.outputTail).not.toContain('line-0\n');
  });

  it('verifies the task merged with a base that moved on, without touching the task branch', async () => {
    pushToBase('from-base.txt', 'new trunk work\n');
    const headBefore = gitIn(worktree, 'rev-parse', 'HEAD');

    const treeFile = join(root, 'tested-tree');
    const captureTree = `node -e "const tree = require('node:child_process').execFileSync('git', ['write-tree']); require('node:fs').writeFileSync(process.env.VERIFY_GATE_TREE_FILE, tree)"`;
    const result = await gate([checkExists('from-base.txt'), checkExists('feature.txt'), captureTree], {
      env: { ...process.env, VERIFY_GATE_TREE_FILE: treeFile },
    });

    expect(result.status).toBe('passed');
    const baseCommit = gitIn(project, 'rev-parse', 'refs/remotes/origin/main^{commit}');
    expect(result).toEqual({
      status: 'passed', base: 'origin/main', baseMerged: true, notes: [],
      facts: {
        taskHead: headBefore, testedTree: readFileSync(treeFile, 'utf-8').trim(),
        baseRef: 'refs/remotes/origin/main', baseCommit, fetchedCommit: baseCommit, fetchSucceeded: true,
        baseMode: 'fresh_merged', fallbackReason: null, dirtyAtRun: false, snapshot: true,
      },
    });
    expect(gitIn(worktree, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(existsSync(join(worktree, 'from-base.txt'))).toBe(false);
    expect(worktreeCount()).toBe(2); // project + task; the temporary one is gone
  });

  it('fails a check that only breaks once the latest base is merged in', async () => {
    pushToBase('from-base.txt', 'new trunk work\n');
    const result = await gate([checkExists('from-base.txt', false)]);
    expect(result).toMatchObject({ status: 'failed', reason: 'command_failed', baseMerged: true });
    expect(worktreeCount()).toBe(2);
  });

  it('reports the files when the base conflicts with the task', async () => {
    commit(worktree, 'shared.txt', 'task version\n', 'task edits shared');
    pushToBase('shared.txt', 'base version\n');

    const result = await gate([PASSING]);

    expect(result).toMatchObject({
      status: 'failed', reason: 'base_conflict', files: ['shared.txt'], base: 'origin/main', notes: [],
      facts: { snapshot: true, baseMode: 'unmerged', fallbackReason: 'merge_failed', testedTree: null },
    });
    expect(worktreeCount()).toBe(2);
    expect(readFileSync(join(worktree, 'shared.txt'), 'utf-8')).toBe('task version\n');
  });

  it('goes on against the local ref when the fetch fails', async () => {
    gitIn(project, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
    const result = await gate([PASSING]);
    expect(result).toMatchObject({
      status: 'passed', base: 'origin/main',
      facts: {
        snapshot: true, fetchSucceeded: false, fetchedCommit: null,
        baseMode: 'local_contained', fallbackReason: 'fetch_failed',
        testedTree: gitIn(worktree, 'rev-parse', 'HEAD^{tree}'),
      },
    });
    if (result.status !== 'passed') throw new Error('expected passed');
    expect(result.notes[0]).toContain('Could not fetch origin/main');
  });

  it('still tests a clean snapshot when no base ref exists', async () => {
    writeFileSync(join(worktree, 'untracked.txt'), 'not part of the snapshot');
    const result = await gate([checkExists('untracked.txt', false)], { baseBranch: 'missing-base' });
    expect(result).toMatchObject({
      status: 'passed', base: null, baseMerged: false,
      facts: {
        snapshot: true, dirtyAtRun: true, fetchSucceeded: false,
        baseRef: null, baseCommit: null, baseMode: 'unmerged', fallbackReason: 'base_missing',
        testedTree: gitIn(worktree, 'rev-parse', 'HEAD^{tree}'),
      },
    });
  });

  it('does not treat a stale tracking ref as fresh after a successful fetch', async () => {
    gitIn(project, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/other-main');
    const localBase = gitIn(project, 'rev-parse', 'refs/remotes/origin/main^{commit}');
    pushToBase('new-trunk.txt', 'new trunk work\n');
    const fetchedBase = gitIn(origin, 'rev-parse', 'refs/heads/main^{commit}');
    expect(fetchedBase).not.toBe(localBase);

    const result = await gate([checkExists('new-trunk.txt', false)]);
    expect(result).toMatchObject({
      status: 'passed', base: 'origin/main', baseMerged: true,
      facts: {
        snapshot: true, fetchSucceeded: true, fetchedCommit: fetchedBase,
        baseRef: 'refs/remotes/origin/main', baseCommit: localBase,
        baseMode: 'local_contained', fallbackReason: 'fetched_ref_mismatch',
      },
    });
  });

  it('persists the tested snapshot from the real gate to both spec directories', async () => {
    const specDirs = [worktree, project].map((checkout) => join(checkout, '.auto-claude', 'specs', '001'));
    for (const dir of specDirs) mkdirSync(dir, { recursive: true });
    const commands = [PASSING];
    const configFingerprint = computeVerificationConfigFingerprint({ commands, baseBranch: 'main' });
    const log = vi.fn();
    const recordGate = createEvidenceRecordingGate((signal) => gate(commands, { signal }), {
      specDirs, configFingerprint, commandCount: commands.length,
      readTaskHead: () => readVerifyTaskHead(worktree),
      log,
    });

    expect((await recordGate()).status).toBe('passed');
    expect(log).not.toHaveBeenCalled();
    const expected = {
      kind: 'ok',
      record: {
        state: 'passed', configFingerprint, commandCount: 1,
        testedTree: gitIn(worktree, 'rev-parse', 'HEAD^{tree}'),
        taskHead: gitIn(worktree, 'rev-parse', 'HEAD^{commit}'),
        baseRef: 'refs/remotes/origin/main', baseCommit: gitIn(project, 'rev-parse', 'refs/remotes/origin/main^{commit}'),
        baseMode: 'fresh_contained', fallbackReason: null, snapshot: true, dirtyAtRun: false, fetchSucceeded: true,
      },
    };
    for (const dir of specDirs) expect(await readVerificationEvidence(dir)).toMatchObject(expected);
  });
});

describe('buildVerifyGateFixRequest', () => {
  it('follows the reviewer format and quotes the output safely', () => {
    const text = buildVerifyGateFixRequest(
      {
        status: 'failed',
        reason: 'command_failed',
        command: 'npm run typecheck',
        outputTail: 'error TS2322\n```\nnot a fence end',
        base: 'origin/main',
        baseMerged: true,
        notes: [],
      },
      new Date('2026-01-01T00:00:00Z'),
    );
    expect(text).toContain('# QA Fix Request');
    expect(text).toContain('**Status**: REJECTED');
    expect(text).toContain('## Critical Issues to Fix');
    expect(text).toContain('`npm run typecheck`');
    expect(text).toContain('````text\nerror TS2322\n```\nnot a fence end\n````');
  });

  it('lists conflicting files for a base conflict', () => {
    const text = buildVerifyGateFixRequest({
      status: 'failed', reason: 'base_conflict', files: ['a.ts', 'b.ts'], base: 'origin/zeenha', notes: [],
    });
    expect(text).toContain('conflicts with origin/zeenha');
    expect(text).toContain('`a.ts`, `b.ts`');
    expect(text).toContain('git fetch origin zeenha');
  });
});

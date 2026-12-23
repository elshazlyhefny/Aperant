/**
 * zeenha fork: the QA verify gate, run against real git, because what it
 * proves is that a task merged with the latest base still passes its checks.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildVerifyGateFixRequest,
  runVerifyGate,
  type VerifyGateFacts,
  type VerifyGateOptions,
} from '../verify-gate';
import { commit, gitIn, GIT_TEST_TIMEOUT_MS, nodeCommand, setupVerifyGateFixture } from './verify-gate-fixture';

let fixture: ReturnType<typeof setupVerifyGateFixture>;
const gate = (commands: string[], extra: Partial<VerifyGateOptions> = {}) =>
  runVerifyGate({
    worktreePath: fixture.worktree,
    projectPath: fixture.project,
    baseBranch: 'main',
    commands,
    waitForLoad: async () => 'quiet',
    ...extra,
  });

const PASS = nodeCommand('process.exitCode = 0');
const HAS_BASE_FILE = nodeCommand("require('node:assert').ok(require('node:fs').existsSync('from-base.txt'))");

describe('runVerifyGate', { timeout: GIT_TEST_TIMEOUT_MS }, () => {
  fixture = setupVerifyGateFixture();

  it('is skipped when the project declares no commands', async () => {
    expect(await gate([])).toEqual({ status: 'skipped' });
    expect(await runVerifyGate({ worktreePath: fixture.worktree, projectPath: fixture.project, baseBranch: 'main', commands: undefined }))
      .toEqual({ status: 'skipped' });
  });

  it('passes in a snapshot when the base is already contained', async () => {
    const result = await gate([PASS, nodeCommand("require('node:assert').ok(require('node:fs').existsSync('feature.txt'))")]);
    expect(result).toMatchObject({ status: 'passed', base: 'origin/main', baseMerged: true, notes: [], facts: { baseMode: 'fresh_contained' } });
  });

  const FAILING = nodeCommand("process.stdout.write('boom-output'); process.stderr.write('on-stderr'); process.exitCode = 3");

  it('stops at the first failing command and reports its output tail', async () => {
    const marker = join(fixture.root, 'ran-after');
    const writeMarker = nodeCommand("require('node:fs').writeFileSync(process.env.AFTER_MARKER, '')");
    const result = await gate([PASS, FAILING, writeMarker], { env: { ...process.env, AFTER_MARKER: marker } });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed' || result.reason !== 'command_failed') throw new Error('expected command_failed');
    expect(result.command).toBe(FAILING);
    expect(result.outputTail).toContain('boom-output');
    expect(result.outputTail).toContain('on-stderr');
    expect(existsSync(marker)).toBe(false);
  });

  it('keeps only the last 4000 characters of output', async () => {
    const result = await gate([nodeCommand("for (let i = 0; i < 2000; i++) process.stdout.write('line-' + i + String.fromCharCode(10)); process.exitCode = 1")]);
    if (result.status !== 'failed' || result.reason !== 'command_failed') throw new Error('expected command_failed');
    expect(result.outputTail.length).toBeLessThanOrEqual(4000);
    expect(result.outputTail).toContain('line-1999');
    expect(result.outputTail).not.toContain('line-0\n');
  });

  it('verifies the task merged with a base that moved on, without touching the task branch', async () => {
    fixture.pushToBase('from-base.txt', 'new trunk work\n');
    const headBefore = gitIn(fixture.worktree, 'rev-parse', 'HEAD');

    const result = await gate([HAS_BASE_FILE]);

    expect(result).toMatchObject({ status: 'passed', base: 'origin/main', baseMerged: true, notes: [], facts: { baseMode: 'fresh_merged' } });
    expect(gitIn(fixture.worktree, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(existsSync(join(fixture.worktree, 'from-base.txt'))).toBe(false);
    expect(fixture.worktreeCount()).toBe(2); // project + task; the temporary one is gone
  });

  it('tells each command which base commit it is checked against', async () => {
    fixture.pushToBase('from-base.txt', 'new trunk work\n');
    const out = join(fixture.root, 'base-commit');
    const result = await gate(
      [nodeCommand("require('node:fs').writeFileSync(process.env.OUT, process.env.APERANT_BASE_COMMIT)")],
      { env: { ...process.env, OUT: out } },
    );
    expect(result.status).toBe('passed');
    if (result.status !== 'passed') return;
    expect(readFileSync(out, 'utf-8')).toBe(result.facts.baseCommit);
  });

  it('fails a check that only breaks once the latest base is merged in', async () => {
    fixture.pushToBase('from-base.txt', 'new trunk work\n');
    const result = await gate([nodeCommand("require('node:assert').equal(require('node:fs').existsSync('from-base.txt'), false)")]);
    expect(result).toMatchObject({ status: 'failed', reason: 'command_failed', baseMerged: true });
    expect(fixture.worktreeCount()).toBe(2);
  });

  it('reports the files when the base conflicts with the task', async () => {
    commit(fixture.worktree, 'shared.txt', 'task version\n', 'task edits shared');
    fixture.pushToBase('shared.txt', 'base version\n');

    const result = await gate([PASS]);

    expect(result).toMatchObject({ status: 'failed', reason: 'base_conflict', files: ['shared.txt'], base: 'origin/main', notes: [], facts: { testedTree: null } });
    expect(fixture.worktreeCount()).toBe(2);
    expect(readFileSync(join(fixture.worktree, 'shared.txt'), 'utf-8')).toBe('task version\n');
  });

  it('goes on against the local ref when the fetch fails', async () => {
    gitIn(fixture.project, 'remote', 'set-url', 'origin', join(fixture.root, 'missing.git'));
    const result = await gate([PASS]);
    expect(result).toMatchObject({ status: 'passed', base: 'origin/main' });
    if (result.status !== 'passed') throw new Error('expected passed');
    expect(result.notes[0]).toContain('Could not fetch origin/main');
  });

  // zeenha fork: Create PR trusts only a clean, fresh snapshot record, so pin
  // the facts it relies on: uncommitted edits, a missing base and a stale ref.
  const fileMissing = (file: string) =>
    nodeCommand(`require('node:assert').equal(require('node:fs').existsSync('${file}'), false)`);

  it('does not test uncommitted edits even when they make the task worktree dirty', async () => {
    writeFileSync(join(fixture.worktree, 'feature.txt'), 'uncommitted\n');
    writeFileSync(join(fixture.worktree, 'untracked.txt'), 'not part of the snapshot');
    const result = await gate([
      nodeCommand("require('node:assert').equal(require('node:fs').readFileSync('feature.txt', 'utf8').trim(), 'feature')"),
      fileMissing('untracked.txt'),
    ]);
    expect(result).toMatchObject({
      status: 'passed',
      facts: { snapshot: true, dirtyAtRun: true, testedTree: gitIn(fixture.worktree, 'rev-parse', 'HEAD^{tree}') },
    });
    expect(readFileSync(join(fixture.worktree, 'feature.txt'), 'utf-8')).toBe('uncommitted\n');
    expect(existsSync(join(fixture.worktree, 'untracked.txt'))).toBe(true);
  });

  it('still tests a clean snapshot when no base ref exists', async () => {
    writeFileSync(join(fixture.worktree, 'untracked.txt'), 'not part of the snapshot');
    const result = await gate([fileMissing('untracked.txt')], { baseBranch: 'missing-base' });
    expect(result).toMatchObject({
      status: 'passed', base: null, baseMerged: false,
      facts: {
        snapshot: true, dirtyAtRun: true, fetchSucceeded: false,
        baseRef: null, baseCommit: null, baseMode: 'unmerged', fallbackReason: 'base_missing',
        testedTree: gitIn(fixture.worktree, 'rev-parse', 'HEAD^{tree}'),
      },
    });
  });

  it('does not treat a stale tracking ref as fresh after a successful fetch', async () => {
    gitIn(fixture.project, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/other-main');
    const localBase = gitIn(fixture.project, 'rev-parse', 'refs/remotes/origin/main^{commit}');
    fixture.pushToBase('new-trunk.txt', 'new trunk work\n');
    const fetchedBase = gitIn(join(fixture.root, 'origin.git'), 'rev-parse', 'refs/heads/main^{commit}');
    expect(fetchedBase).not.toBe(localBase);

    const result = await gate([fileMissing('new-trunk.txt')]);
    expect(result).toMatchObject({
      status: 'passed', base: 'origin/main', baseMerged: true,
      facts: {
        snapshot: true, fetchSucceeded: true, fetchedCommit: fetchedBase,
        baseRef: 'refs/remotes/origin/main', baseCommit: localBase,
        baseMode: 'local_contained', fallbackReason: 'fetched_ref_mismatch',
      },
    });
  });
});

describe('buildVerifyGateFixRequest', () => {
  const facts: VerifyGateFacts = {
    taskHead: null, testedTree: null, baseRef: null, baseCommit: null,
    fetchSucceeded: false, fetchedCommit: null, baseMode: 'unmerged',
    fallbackReason: 'base_missing', dirtyAtRun: null, snapshot: true,
  };

  it('follows the reviewer format and quotes the output safely', () => {
    const text = buildVerifyGateFixRequest(
      {
        status: 'failed',
        reason: 'command_failed',
        command: 'npm run typecheck',
        failedCommandIndex: 0,
        timedOut: false,
        aborted: false,
        facts,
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
      status: 'failed', reason: 'base_conflict', files: ['a.ts', 'b.ts'], base: 'origin/zeenha', notes: [], facts,
    });
    expect(text).toContain('conflicts with origin/zeenha');
    expect(text).toContain('`a.ts`, `b.ts`');
    expect(text).toContain('git fetch origin zeenha');
  });
});

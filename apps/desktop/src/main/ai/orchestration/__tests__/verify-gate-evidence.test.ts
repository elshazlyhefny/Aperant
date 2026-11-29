/** zeenha fork: prove what the persisted evidence means using a real Git remote and worktrees. */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgressReporter } from '../../../headless/progress';
import {
  computeVerificationConfigFingerprint,
  createEvidenceRecordingGate,
  readVerificationEvidence,
  VERIFICATION_EVIDENCE_FILE,
} from '../verification-evidence';
import { collectVerificationFacts, readTaskHead, resolveVerificationView } from '../verification-facts';
import { runVerifyGate } from '../verify-gate';
import { commit, gitIn, GIT_TEST_TIMEOUT_MS, nodeCommand, setupVerifyGateFixture } from './verify-gate-fixture';

const fixture = setupVerifyGateFixture();
const specPath = join('.auto-claude', 'specs', '001');
const main = 'main';
const baseRef = 'refs/remotes/origin/main';
const writeMarker = "require('node:fs').writeFileSync(require('node:path').join(process.env.MARKER_DIR, 'ran'), process.cwd())";
const mark = nodeCommand(writeMarker);
const markerDir = () => join(fixture.root, 'markers');
const markerFile = () => join(markerDir(), 'ran');
const specDirs = () => [join(fixture.worktree, specPath), join(fixture.project, specPath)] as const;

beforeEach(() => {
  // Real spec dirs already have a plan. An empty untracked directory would
  // first appear in porcelain status when the gate puts evidence in it.
  for (const dir of specDirs()) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'implementation_plan.json'), '{}');
  }
  mkdirSync(markerDir());
});

function snapshotProject() {
  // Fetch is allowed to change refs/remotes, not the base checkout or local branches.
  return {
    head: gitIn(fixture.project, 'rev-parse', 'HEAD'),
    branches: gitIn(fixture.project, 'for-each-ref', 'refs/heads'),
    status: gitIn(fixture.project, 'status', '--porcelain'),
    staged: gitIn(fixture.project, 'ls-files', '-s'),
    worktrees: fixture.worktreeCount(),
  };
}

function setVerifyCommands(verifyCommands: string[]): void {
  writeFileSync(join(fixture.project, '.aperant.json'), JSON.stringify({ verifyCommands }));
}

function prepareGate(commands = [mark], baseBranch = main, env?: NodeJS.ProcessEnv) {
  setVerifyCommands(commands);
  const log = vi.fn();
  const gate = createEvidenceRecordingGate(
    (signal) => runVerifyGate({
      signal, commands, baseBranch, projectPath: fixture.project, worktreePath: fixture.worktree,
      env: { ...process.env, ...env, MARKER_DIR: markerDir() },
      waitForLoad: async () => 'quiet',
      timeoutMs: 30_000,
    }),
    {
      specDirs: specDirs(),
      configFingerprint: computeVerificationConfigFingerprint({ commands, baseBranch }),
      commandCount: commands.length,
      readTaskHead: () => readTaskHead(fixture.worktree),
      log,
    },
  );
  return { gate, log };
}

async function readRun(baseBranch = main, baseline = snapshotProject()) {
  const [worktreeSpecDir, mainSpecDir] = specDirs();
  const read = await readVerificationEvidence(worktreeSpecDir);
  expect(read.kind).toBe('ok');
  if (read.kind !== 'ok') throw new Error(`Expected verification evidence, got ${read.kind}`);
  const paths = specDirs().map((dir) => join(dir, VERIFICATION_EVIDENCE_FILE));
  const bytes = paths.map((file) => readFileSync(file, 'utf-8'));
  expect(bytes[0]).toBe(bytes[1]);
  const view = await resolveVerificationView({
    worktreeSpecDir, mainSpecDir, taskDir: fixture.worktree, projectPath: fixture.project, baseBranch,
  });
  expect(paths.map((file) => readFileSync(file, 'utf-8'))).toEqual(bytes);
  expect(snapshotProject()).toEqual(baseline);
  return { record: read.record, view, bytes };
}

async function runAndRead(commands?: string[], baseBranch = main, env?: NodeJS.ProcessEnv) {
  const { gate, log } = prepareGate(commands, baseBranch, env);
  const baseline = snapshotProject();
  const result = await gate();
  expect(log).not.toHaveBeenCalled();
  expect(snapshotProject()).toEqual(baseline);
  return { result, ...(await readRun(baseBranch, baseline)) };
}

describe('verification evidence against real Git', { timeout: GIT_TEST_TIMEOUT_MS }, () => {
  it('records the exact merged tree when the fetched base is ahead', async () => {
    fixture.pushToBase('from-base.txt', 'new base work\n');
    const taskHead = gitIn(fixture.worktree, 'rev-parse', 'HEAD');
    const captureTree = nodeCommand([
      "const fs = require('node:fs'), assert = require('node:assert')",
      "assert.ok(fs.existsSync('from-base.txt'))",
      "assert.ok(fs.existsSync('feature.txt'))",
      "const tree = require('node:child_process').execFileSync('git', ['write-tree'], { encoding: 'utf8' })",
      "fs.writeFileSync(require('node:path').join(process.env.MARKER_DIR, 'tree'), tree)",
      writeMarker,
    ].join('; '));

    const { result, record, view } = await runAndRead([captureTree]);
    const baseCommit = gitIn(fixture.project, 'rev-parse', baseRef);
    const testedTree = readFileSync(join(markerDir(), 'tree'), 'utf-8').trim();
    expect(existsSync(markerFile())).toBe(true);
    expect(testedTree).not.toBe(gitIn(fixture.worktree, 'rev-parse', 'HEAD^{tree}'));
    expect(result).toMatchObject({ status: 'passed', facts: { fetchedCommit: baseCommit } });
    expect(record).toMatchObject({
      state: 'passed', baseMode: 'fresh_merged', fetchSucceeded: true, baseRef, baseCommit, taskHead, testedTree,
      snapshot: true, dirtyAtRun: false,
    });
    expect(view).toMatchObject({ state: 'verified_fresh', reason: null, testedTree });
  });

  it('tests a detached snapshot of HEAD when the fetched base is already contained', async () => {
    const detached = "require('node:assert').equal(require('node:child_process').execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim(), 'HEAD')";
    const { result, record, view } = await runAndRead([nodeCommand(`${detached}; ${writeMarker}`)]);
    expect(result.status).toBe('passed');
    expect(readFileSync(markerFile(), 'utf-8')).not.toBe(fixture.worktree);
    expect(record).toMatchObject({
      state: 'passed', baseMode: 'fresh_contained', snapshot: true, fetchSucceeded: true,
      testedTree: gitIn(fixture.worktree, 'rev-parse', 'HEAD^{tree}'),
    });
    expect(view).toMatchObject({ state: 'verified_fresh', reason: null });
  });

  it('runs checks against the available local ref when origin is unreachable', async () => {
    gitIn(fixture.project, 'remote', 'set-url', 'origin', join(fixture.root, 'missing.git'));
    const { result, record, view } = await runAndRead();
    expect(result.status).toBe('passed');
    expect(existsSync(markerFile())).toBe(true);
    expect(record).toMatchObject({
      state: 'passed', fetchSucceeded: false, baseMode: 'local_contained', fallbackReason: 'fetch_failed',
      baseRef, baseCommit: gitIn(fixture.project, 'rev-parse', baseRef), snapshot: true,
    });
    expect(view).toMatchObject({ state: 'fallback', reason: 'fetch_failed' });
  });

  it('runs checks on the unmerged snapshot when the base is missing', async () => {
    const { result, record, view } = await runAndRead([mark], 'no-such-base');
    expect(result.status).toBe('passed');
    expect(existsSync(markerFile())).toBe(true);
    expect(record).toMatchObject({
      state: 'passed', fetchSucceeded: false, baseMode: 'unmerged', fallbackReason: 'base_missing',
      baseRef: null, baseCommit: null, snapshot: true,
    });
    expect(view).toMatchObject({ state: 'fallback', reason: 'base_missing' });
  });

  it.each([true, false])('excludes task edits and evidence files (gitignored: %s)', async (ignored) => {
    const taskDir = fixture.worktree;
    if (ignored) commit(taskDir, '.gitignore', '.auto-claude/\n', 'ignore local artifacts');
    writeFileSync(join(taskDir, 'shared.txt'), 'uncommitted\n');
    writeFileSync(join(taskDir, 'untracked.txt'), 'uncommitted\n');
    const checkCommitted = nodeCommand([
      "const fs = require('node:fs'), assert = require('node:assert')",
      "assert.equal(fs.existsSync('untracked.txt'), false)",
      "assert.equal(fs.readFileSync('shared.txt', 'utf8').trim(), 'one')",
      writeMarker,
    ].join('; '));
    const facts = () => collectVerificationFacts({ taskDir, baseRef });
    expect(await facts()).toMatchObject({ worktreeDirty: true });

    const { result, record, view } = await runAndRead([checkCommitted]);
    expect(result).toMatchObject({ status: 'passed' });
    if (result.status !== 'passed') throw new Error('Expected the committed-only check to pass');
    expect(result.notes).toContain('Uncommitted changes in the task worktree were not part of this check.');
    expect(existsSync(markerFile())).toBe(true);
    expect(record).toMatchObject({ dirtyAtRun: true, baseMode: 'fresh_contained' });
    expect(view).toMatchObject({ state: 'unavailable', reason: 'task_changed' });

    gitIn(taskDir, 'checkout', '--', '.');
    gitIn(taskDir, 'clean', '-fd', '-e', '.auto-claude/');
    expect(await facts()).toMatchObject({ worktreeDirty: false });
    expect(await readRun()).toMatchObject({ record, view: { state: 'verified_fresh', dirtyAtRun: true } });
  });

  it('keeps a failed check’s command, output and paths out of evidence and headless output', async () => {
    const secret = `sk-test-${randomUUID()}`;
    const command = nodeCommand(`${writeMarker}; process.stdout.write(process.env.SECRET_TOKEN); process.exitCode = 1`);
    const { result, record, view, bytes } = await runAndRead([nodeCommand('process.exitCode = 0'), command], main, { SECRET_TOKEN: secret });
    expect(result).toMatchObject({ status: 'failed', reason: 'command_failed', failedCommandIndex: 1 });
    if (result.status !== 'failed' || result.reason !== 'command_failed') throw new Error('Expected command failure');
    expect(result.outputTail).toContain(secret);
    expect(record).toMatchObject({ state: 'failed', failureKind: 'command_failed', failedCommandIndex: 1 });
    expect(view).toMatchObject({ state: 'failed', reason: 'command_failed' });

    const out = vi.fn<(line: string) => void>();
    createProgressReporter({ json: true, out }).summary({ kind: 'qa_failed', exitCode: 2 }, { verification: view });
    expect(out).toHaveBeenCalledTimes(1);
    const [line] = out.mock.calls[0];
    expect(JSON.parse(line)).toMatchObject({
      type: 'result', kind: 'qa_failed', exitCode: 2, verification: { state: 'failed', reason: 'command_failed' },
    });
    const testedPath = readFileSync(markerFile(), 'utf-8');
    for (const text of [...bytes, JSON.stringify(view), line]) {
      for (const unsafe of [secret, command, 'SECRET_TOKEN', fixture.root, tmpdir(), testedPath]) {
        expect(text).not.toContain(unsafe);
        expect(text).not.toContain(JSON.stringify(unsafe).slice(1, -1));
      }
    }
  });

  it('invalidates the same record independently when the task, base or config changes', async () => {
    const { record, view } = await runAndRead();
    expect(view.state).toBe('verified_fresh');
    const taskHead = gitIn(fixture.worktree, 'rev-parse', 'HEAD');
    commit(fixture.worktree, 'later.txt', 'new work\n', 'advance task');
    expect(await readRun()).toMatchObject({ record, view: { state: 'unavailable', reason: 'task_changed' } });

    gitIn(fixture.worktree, 'reset', '--hard', taskHead);
    fixture.pushToBase('later-base.txt', 'new base work\n');
    gitIn(fixture.project, 'fetch', 'origin', main);
    expect(await readRun()).toMatchObject({ record, view: { state: 'unavailable', reason: 'base_changed' } });

    // Use a fresh pass at the moved base so only the config differs in this check.
    const refreshed = await runAndRead();
    expect(refreshed.view.state).toBe('verified_fresh');
    setVerifyCommands([nodeCommand('process.exitCode = 0')]);
    expect(await readRun()).toMatchObject({ record: refreshed.record, view: { state: 'unavailable', reason: 'config_changed' } });
  });

  it('keeps the started marker when aborted mid-command and removes the snapshot', async () => {
    const { gate, log } = prepareGate([nodeCommand(`${writeMarker}; setTimeout(() => {}, 20000)`)]);
    const controller = new AbortController();
    const baseline = snapshotProject();
    const pending = gate(controller.signal);
    let started: Awaited<ReturnType<typeof readVerificationEvidence>> | undefined;
    try {
      await vi.waitFor(() => expect(existsSync(markerFile())).toBe(true), { timeout: 15_000 });
      started = await readVerificationEvidence(specDirs()[0]);
    } finally {
      controller.abort();
      expect(await pending).toMatchObject({ status: 'failed', reason: 'command_failed', aborted: true, timedOut: false });
    }
    expect(log).not.toHaveBeenCalled();
    expect(snapshotProject()).toEqual(baseline);
    const { record, view } = await readRun(main, baseline);
    expect(started).toEqual({ kind: 'ok', record });
    expect(record.state).toBe('started');
    expect(view).toMatchObject({ state: 'unavailable', reason: 'interrupted' });
  });

  it('never starts a command when the signal is already aborted', async () => {
    setVerifyCommands([mark]);
    const worktreesBefore = fixture.worktreeCount();
    const result = await runVerifyGate({
      signal: AbortSignal.abort(),
      commands: [mark],
      baseBranch: main,
      projectPath: fixture.project,
      worktreePath: fixture.worktree,
      env: { ...process.env, MARKER_DIR: markerDir() },
      waitForLoad: async () => 'quiet',
      timeoutMs: 30_000,
    });
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'command_failed',
      aborted: true,
      failedCommandIndex: 0,
      outputTail: '',
    });
    expect(existsSync(markerFile())).toBe(false);
    expect(fixture.worktreeCount()).toBe(worktreesBefore);
  });
});

/**
 * zeenha fork: the verify commands run once per QA round, before the review. A
 * real Git remote and worktree prove when that pass still covers the approval.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionResult } from '../../session/types';
import { checkCreatePRVerification } from '../create-pr-verification';
import { QALoop } from '../qa-loop';
import {
  computeVerificationConfigFingerprint,
  createEvidenceRecordingGate,
  readVerificationEvidence,
} from '../verification-evidence';
import { readTaskHead } from '../verification-facts';
import { runVerifyGate, type VerifyGate, type VerifyGateResult, verifyGateReviewerNote } from '../verify-gate';
import { commit, gitIn, GIT_TEST_TIMEOUT_MS, nodeCommand, setupVerifyGateFixture } from './verify-gate-fixture';

const COUNT = nodeCommand("require('node:fs').appendFileSync(process.env.RUNS_FILE, 'x')");
const OTHER = nodeCommand('process.exitCode = 0');
const completed: SessionResult = {
  outcome: 'completed', stepsExecuted: 1, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  messages: [], durationMs: 1, toolCallCount: 0,
};

describe('reusing the verify gate pass from before the review', { timeout: GIT_TEST_TIMEOUT_MS }, () => {
  const fixture = setupVerifyGateFixture();
  let commands: string[];
  let specDir: string;

  beforeEach(() => {
    commands = [COUNT];
    specDir = join(fixture.root, 'spec');
    mkdirSync(specDir);
    writeFileSync(join(specDir, 'implementation_plan.json'), JSON.stringify({
      phases: [{ name: 'Build', subtasks: [{ id: 's1', description: 'Do it', status: 'completed' }] }],
    }));
  });

  const runs = () => {
    const file = join(fixture.root, 'runs');
    return existsSync(file) ? readFileSync(file, 'utf-8').length : 0;
  };

  const gate: VerifyGate = (signal, run) => createEvidenceRecordingGate(
    (s, r) => runVerifyGate({
      worktreePath: fixture.worktree, projectPath: fixture.project, baseBranch: 'main', commands,
      signal: s, reuse: r?.reuse, waitForLoad: async () => 'quiet',
      env: { ...process.env, RUNS_FILE: join(fixture.root, 'runs') },
    }),
    {
      specDirs: [specDir],
      configFingerprint: computeVerificationConfigFingerprint({ commands, baseBranch: 'main' }),
      commandCount: commands.length,
      readTaskHead: () => readTaskHead(fixture.worktree),
      log: vi.fn(),
    },
  )(signal, run);

  /** One approving QA round. `duringReview` is what happens while the reviewer works. */
  async function approveOnce(duringReview: () => void = () => undefined) {
    const planPath = join(specDir, 'implementation_plan.json');
    const runsBeforeReview: number[] = [];
    const loop = new QALoop({
      specDir, projectDir: fixture.worktree, maxIterations: 1, verifyGate: gate,
      generatePrompt: async () => 'prompt',
      runSession: async () => {
        runsBeforeReview.push(runs());
        expect(await readVerificationEvidence(specDir)).toEqual({ kind: 'missing' });
        duringReview();
        const plan = JSON.parse(readFileSync(planPath, 'utf-8'));
        plan.qa_signoff = { status: 'approved', timestamp: new Date().toISOString(), issues_found: [] };
        writeFileSync(planPath, JSON.stringify(plan));
        return completed;
      },
    });
    const outcome = await loop.run();
    expect(outcome.approved).toBe(true);
    expect(runsBeforeReview).toEqual([1]);
    return readVerificationEvidence(specDir);
  }

  it.each(['contained', 'merged'])('runs the commands once when nothing changes (base %s)', async (base) => {
    if (base === 'merged') fixture.pushToBase('from-base.txt', 'base work\n');
    const evidence = await approveOnce();

    expect(runs()).toBe(1);
    expect(evidence).toMatchObject({ kind: 'ok', record: { state: 'passed', dirtyAtRun: false } });
    if (evidence.kind !== 'ok' || evidence.record.state !== 'passed') throw new Error('expected a passed record');
    const { testedTree, baseCommit, taskHead } = evidence.record;
    expect(baseCommit).toBe(gitIn(fixture.project, 'rev-parse', 'refs/remotes/origin/main'));
    // Create PR must still accept the record a reused pass leaves.
    expect(checkCreatePRVerification(
      evidence,
      { commit: taskHead ?? '', tree: testedTree ?? '' },
      { freshBase: baseCommit, configFingerprint: computeVerificationConfigFingerprint({ commands, baseBranch: 'main' }) },
    )).toEqual({ ok: true });
  });

  it('runs them again when the task changes during the review', async () => {
    const evidence = await approveOnce(() => commit(fixture.worktree, 'late.txt', 'late\n', 'late change'));
    expect(runs()).toBe(2);
    expect(evidence).toMatchObject({
      kind: 'ok', record: { state: 'passed', testedTree: gitIn(fixture.worktree, 'rev-parse', 'HEAD^{tree}') },
    });
  });

  it('runs them again on a new task commit, even with the same files', async () => {
    await approveOnce(() => gitIn(fixture.worktree, 'commit', '-q', '--no-gpg-sign', '--allow-empty', '-m', 'empty'));
    expect(runs()).toBe(2);
  });

  it('runs them again when the base moves on the remote during the review', async () => {
    await approveOnce(() => fixture.pushToBase('from-base.txt', 'base work\n'));
    expect(runs()).toBe(2);
  });

  it('runs them again when the worktree is left dirty', async () => {
    await approveOnce(() => writeFileSync(join(fixture.worktree, 'stray.txt'), 'uncommitted\n'));
    expect(runs()).toBe(2);
  });

  it('runs them again when the base can no longer be fetched', async () => {
    await approveOnce(() => gitIn(fixture.project, 'remote', 'set-url', 'origin', join(fixture.root, 'missing.git')));
    expect(runs()).toBe(2);
  });

  it('runs the new list when the commands change during the review', async () => {
    await approveOnce(() => { commands = [OTHER, COUNT]; });
    expect(runs()).toBe(2);
  });

  it('never reuses a pass that does not say which commands ran, or a failure', async () => {
    const first = await gate(undefined, { beforeReview: true });
    if (first.status !== 'passed') throw new Error('expected a pass');
    const failed: VerifyGateResult = {
      status: 'failed', reason: 'command_failed', command: COUNT, outputTail: '', failedCommandIndex: 0,
      timedOut: false, aborted: false, base: first.base, baseMerged: true, notes: [], facts: first.facts,
    };
    await gate(undefined, { reuse: { ...first, commands: undefined } });
    await gate(undefined, { reuse: failed });
    expect(runs()).toBe(3);
    expect(fixture.worktreeCount()).toBe(2);
  });

  it('warns the reviewer when uncommitted changes were not covered', async () => {
    expect(verifyGateReviewerNote(await gate())).not.toContain('did not cover');
    appendFileSync(join(fixture.worktree, 'feature.txt'), 'uncommitted\n');
    expect(verifyGateReviewerNote(await gate())).toContain('did not cover');
    expect(verifyGateReviewerNote({ status: 'skipped' })).toBeUndefined();
  });
});

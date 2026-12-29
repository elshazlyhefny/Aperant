/**
 * zeenha fork: an LLM approval only stands when the verify gate passes. Both QA
 * paths (the build orchestrator's QA phase and the standalone QA loop) must turn
 * a gate failure into a rejection that the fixer then works on. The gate also
 * runs before each review, so failing work never reaches the reviewer.
 * Recording evidence must preserve those verdicts, and a resumed approval that
 * the gate checks again records that new run.
 */
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionResult } from '../../session/types';
import { BuildOrchestrator, type SessionRunConfig } from '../build-orchestrator';
import { QALoop, type QASessionRunConfig } from '../qa-loop';
import {
  computeVerificationConfigFingerprint,
  createEvidenceRecordingGate,
  readVerificationEvidence,
} from '../verification-evidence';
import type { VerifyGate, VerifyGateFacts, VerifyGateResult } from '../verify-gate';

let specDir: string;
beforeEach(async () => {
  specDir = await mkdtemp(join(tmpdir(), 'qa-verify-gate-'));
});
afterEach(() => rm(specDir, { recursive: true, force: true }));

const completed: SessionResult = {
  outcome: 'completed', stepsExecuted: 1, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  messages: [], durationMs: 1, toolCallCount: 0,
};

const exists = (path: string) => access(path).then(() => true, () => false);
const fixRequest = () => readFile(join(specDir, 'QA_FIX_REQUEST.md'), 'utf-8');

const COMMAND = 'npm run typecheck';
const BASE_COMMIT = 'b'.repeat(40);
const facts: VerifyGateFacts = {
  taskHead: 'a'.repeat(40),
  testedTree: 'c'.repeat(40),
  baseRef: 'refs/remotes/origin/main',
  baseCommit: BASE_COMMIT,
  fetchSucceeded: true,
  fetchedCommit: BASE_COMMIT,
  baseMode: 'fresh_merged',
  fallbackReason: null,
  dirtyAtRun: false,
  snapshot: true,
};
const FAILED: VerifyGateResult = {
  status: 'failed', reason: 'command_failed', command: COMMAND,
  outputTail: 'error TS2322: Type string is not assignable',
  failedCommandIndex: 0, timedOut: false, aborted: false,
  base: 'origin/main', baseMerged: true, notes: [], facts,
};
const PASSED: VerifyGateResult = { status: 'passed', base: 'origin/main', baseMerged: true, notes: [], facts, commands: [COMMAND] };

function gateSequence(results: VerifyGateResult[]) {
  return vi.fn<VerifyGate>(async () => results.shift() ?? PASSED);
}

function recordingGate(gate: VerifyGate) {
  return createEvidenceRecordingGate(gate, {
    specDirs: [specDir],
    configFingerprint: computeVerificationConfigFingerprint({ commands: [COMMAND], baseBranch: 'main' }),
    commandCount: 1,
    readTaskHead: async () => facts.taskHead,
    log: vi.fn(),
  });
}

describe('BuildOrchestrator QA phase with the verify gate', () => {
  function build(verifyGate?: VerifyGate, verdicts: string[] = []) {
    const agents: string[] = [];
    const reviewRounds: (number | undefined)[] = [];
    const notes: (string | undefined)[] = [];
    const fixRequestsSeen: string[] = [];
    const runSession = vi.fn(async (config: SessionRunConfig) => {
      agents.push(config.agentType);
      if (config.agentType === 'qa_reviewer') {
        reviewRounds.push(config.reviewRound);
        await writeFile(join(specDir, 'qa_report.md'), verdicts.shift() ?? 'Status: PASSED');
      } else {
        fixRequestsSeen.push(await fixRequest());
      }
      return completed;
    });
    const logs: string[] = [];
    const orchestrator = new BuildOrchestrator({
      specDir, projectDir: specDir, runSession, verifyGate, waitBeforeQARetry: async () => undefined,
      generatePrompt: async (agentType, _phase, context) => {
        if (agentType === 'qa_reviewer') notes.push(context.verifyGateNote);
        return 'prompt';
      },
    });
    orchestrator.on('log', (m: string) => logs.push(m));
    const runQA = () => (orchestrator as unknown as { runQAPhase(): Promise<{ success: boolean; error?: string }> }).runQAPhase();
    return { runQA, agents, fixRequestsSeen, logs, reviewRounds, notes };
  }

  it('sends a gate failure to the fixer even though the reviewer approved', async () => {
    const verifyGate = gateSequence([PASSED, FAILED, PASSED, PASSED]);
    const { runQA, agents, fixRequestsSeen, logs } = build(recordingGate(verifyGate));

    expect(await runQA()).toEqual({ success: true });
    expect(agents).toEqual(['qa_reviewer', 'qa_fixer', 'qa_reviewer']);
    expect(verifyGate).toHaveBeenCalledTimes(4);
    expect(fixRequestsSeen[0]).toContain('npm run typecheck');
    expect(fixRequestsSeen[0]).toContain('error TS2322');
    expect(logs.some((l) => l.startsWith('Verify gate failed'))).toBe(true);
    expect(await exists(join(specDir, 'QA_FIX_REQUEST.md'))).toBe(false);
    expect(await readVerificationEvidence(specDir)).toMatchObject({
      kind: 'ok', record: { state: 'passed', testedTree: facts.testedTree },
    });
  });

  it('sends a gate failure before the review to the fixer without a reviewer session', async () => {
    const { runQA, agents, fixRequestsSeen, reviewRounds } = build(gateSequence([FAILED]));

    expect(await runQA()).toEqual({ success: true });
    expect(agents).toEqual(['qa_fixer', 'qa_reviewer']);
    expect(fixRequestsSeen[0]).toContain('npm run typecheck');
    // Still the first review: the reviewer defers small bugs from the second on.
    expect(reviewRounds).toEqual([1]);
  });

  it('tells the reviewer what passed, and offers that pass for reuse on the approval', async () => {
    const verifyGate = gateSequence([]);
    const { runQA, notes } = build(verifyGate);

    expect(await runQA()).toEqual({ success: true });
    expect(notes[0]).toContain('VERIFY COMMANDS ALREADY PASSED');
    expect(notes[0]).toContain(`- \`${COMMAND}\``);
    expect(notes[0]).toContain(BASE_COMMIT);
    expect(verifyGate.mock.calls.map(([, run]) => run)).toEqual([
      { beforeReview: true, reuse: undefined },
      { reuse: PASSED },
    ]);
  });

  it('offers the same pass again when a review without a verdict is retried', async () => {
    const verifyGate = gateSequence([]);
    const { runQA, agents } = build(verifyGate, ['no verdict here']);

    expect(await runQA()).toEqual({ success: true });
    expect(agents).toEqual(['qa_reviewer', 'qa_reviewer']);
    expect(verifyGate.mock.calls[1][1]).toEqual({ beforeReview: true, reuse: PASSED });
  });

  // Create PR trusts a 'passed' record, so only an approval may leave one.
  it('leaves no passed evidence for work the reviewer rejects', async () => {
    const rejected = Array.from({ length: 3 }, () => 'Status: REJECTED');
    const { runQA } = build(recordingGate(gateSequence([])), rejected);
    await writeFile(join(specDir, 'QA_FIX_REQUEST.md'), 'from the reviewer');

    expect((await runQA()).success).toBe(false);
    expect(await readVerificationEvidence(specDir)).toEqual({ kind: 'missing' });
  });

  it('still gives the reviewer three rounds after a gate failure before the first review', async () => {
    const { runQA, reviewRounds } = build(gateSequence([FAILED]), ['Status: REJECTED', 'Status: REJECTED']);

    expect(await runQA()).toEqual({ success: true });
    expect(reviewRounds).toEqual([1, 2, 3]);
  });

  it('fails the build, leaving no approving report, when the gate keeps failing', async () => {
    const { runQA, agents } = build(recordingGate(gateSequence([FAILED, FAILED, FAILED, FAILED])));

    expect(await runQA()).toEqual({ success: false, error: 'QA review failed after maximum fix cycles' });
    expect(agents).toEqual(['qa_fixer', 'qa_fixer', 'qa_fixer']);
    const report = await readFile(join(specDir, 'qa_report.md'), 'utf-8');
    expect(report.toLowerCase()).not.toContain('status: passed');
    expect(report).toContain('Status: REJECTED');
    expect(await readVerificationEvidence(specDir)).toMatchObject({
      kind: 'ok', record: { state: 'failed', failureKind: 'command_failed', failedCommandIndex: 0 },
    });
  });

  it('behaves as before without a gate or with a skipped one', async () => {
    expect(await build().runQA()).toEqual({ success: true });
    const skipped = build(async () => ({ status: 'skipped' }));
    expect(await skipped.runQA()).toEqual({ success: true });
    expect(skipped.notes).toEqual([undefined]);
    expect(skipped.logs.filter((l) => l.startsWith('Verify gate skipped'))).toHaveLength(1);
    expect(skipped.agents).toEqual(['qa_reviewer']);
  });
});

describe('QALoop with the verify gate', () => {
  const planPath = () => join(specDir, 'implementation_plan.json');

  async function writePlan(): Promise<void> {
    await writeFile(planPath(), JSON.stringify({
      phases: [{ name: 'Build', subtasks: [{ id: 's1', description: 'Do it', status: 'completed' }] }],
    }, null, 2));
  }

  async function approve(): Promise<void> {
    const plan = JSON.parse(await readFile(planPath(), 'utf-8'));
    plan.qa_signoff = { status: 'approved', timestamp: new Date().toISOString(), qa_session: 1, issues_found: [] };
    await writeFile(planPath(), JSON.stringify(plan, null, 2));
  }

  async function runLoop(verifyGate: VerifyGate | undefined, maxIterations = 5) {
    const agents: string[] = [];
    const reviewRounds: (number | undefined)[] = [];
    const notes: (string | undefined)[] = [];
    const fixRequestsSeen: string[] = [];
    const loop = new QALoop({
      specDir,
      projectDir: specDir,
      maxIterations,
      verifyGate,
      generatePrompt: async (agentType, context) => {
        if (agentType === 'qa_reviewer') notes.push(context.verifyGateNote);
        return 'prompt';
      },
      runSession: async (cfg: QASessionRunConfig) => {
        agents.push(cfg.agentType);
        if (cfg.agentType === 'qa_reviewer') {
          reviewRounds.push(cfg.reviewRound);
          await approve();
        } else fixRequestsSeen.push(await fixRequest());
        return completed;
      },
    });
    const outcome = await loop.run();
    return { outcome, agents, fixRequestsSeen, reviewRounds, notes };
  }

  beforeEach(writePlan);

  it('flips an approval to a rejection, runs the fixer, then approves once the gate passes', async () => {
    const verifyGate = gateSequence([PASSED, FAILED, PASSED, PASSED]);
    const { outcome, agents, fixRequestsSeen } = await runLoop(recordingGate(verifyGate));

    expect(outcome.approved).toBe(true);
    expect(agents).toEqual(['qa_reviewer', 'qa_fixer', 'qa_reviewer']);
    expect(fixRequestsSeen[0]).toContain('npm run typecheck');
    const plan = JSON.parse(await readFile(planPath(), 'utf-8'));
    expect(plan.qa_iteration_history.map((r: { status: string }) => r.status)).toEqual(['rejected', 'approved']);
    expect(plan.qa_iteration_history[0].issues[0].title).toBe('Verify gate: npm run typecheck failed');
    // Approval clears the gate's request, like a reviewer's
    expect(await exists(join(specDir, 'QA_FIX_REQUEST.md'))).toBe(false);
    expect(await readVerificationEvidence(specDir)).toMatchObject({
      kind: 'ok', record: { state: 'passed', testedTree: facts.testedTree },
    });
  });

  it('records a gate failure before the review as a rejection and goes straight to the fixer', async () => {
    const { outcome, agents, fixRequestsSeen, reviewRounds, notes } = await runLoop(gateSequence([FAILED]));

    expect(outcome.approved).toBe(true);
    expect(agents).toEqual(['qa_fixer', 'qa_reviewer']);
    expect(fixRequestsSeen[0]).toContain('npm run typecheck');
    expect(reviewRounds).toEqual([1]);
    expect(notes[0]).toContain('VERIFY COMMANDS ALREADY PASSED');
    const plan = JSON.parse(await readFile(planPath(), 'utf-8'));
    expect(plan.qa_iteration_history.map((r: { status: string }) => r.status)).toEqual(['rejected', 'approved']);
  });

  it('escalates a gate failure that keeps coming back, without a reviewer session', async () => {
    const { outcome, agents } = await runLoop(gateSequence([FAILED, FAILED, FAILED]));

    expect(outcome).toMatchObject({ approved: false, reason: 'recurring_issues' });
    expect(agents).not.toContain('qa_reviewer');
  });

  it('does not leave an approved signoff behind when it stops on a gate failure', async () => {
    const { outcome } = await runLoop(recordingGate(gateSequence([PASSED, FAILED])), 1);

    expect(outcome.approved).toBe(false);
    const plan = JSON.parse(await readFile(planPath(), 'utf-8'));
    expect(plan.qa_signoff.status).toBe('rejected');
    expect(await exists(join(specDir, 'QA_FIX_REQUEST.md'))).toBe(true);
    expect(await readVerificationEvidence(specDir)).toMatchObject({
      kind: 'ok', record: { state: 'failed', failureKind: 'command_failed', failedCommandIndex: 0 },
    });
  });

  // zeenha fork: resuming an approved build reruns the gate (#248), so the
  // evidence must describe that run, not the one before the interruption.
  it('records the rerun gate when resuming an already-approved build', async () => {
    await approve();
    await recordingGate(gateSequence([PASSED]))();
    const before = await readVerificationEvidence(specDir);
    if (before.kind !== 'ok') throw new Error('expected seeded evidence');
    const verifyGate = gateSequence([FAILED, PASSED]);

    const { outcome, agents } = await runLoop(recordingGate(verifyGate));

    expect(outcome.approved).toBe(true);
    expect(agents).toEqual(['qa_fixer', 'qa_reviewer']);
    expect(verifyGate).toHaveBeenCalledTimes(3);
    const after = await readVerificationEvidence(specDir);
    expect(after).toMatchObject({ kind: 'ok', record: { state: 'passed', testedTree: facts.testedTree } });
    if (after.kind !== 'ok') throw new Error('expected recorded evidence');
    expect(after.record.runId).not.toBe(before.record.runId);
  });

  it('approves at once without a gate or with a skipped one', async () => {
    expect((await runLoop(undefined)).agents).toEqual(['qa_reviewer']);
    await writePlan();
    const skipped = await runLoop(async () => ({ status: 'skipped' }));
    expect(skipped.outcome.approved).toBe(true);
    expect(skipped.agents).toEqual(['qa_reviewer']);
  });
});

// zeenha fork: the gate runs after the approval is written. A run stopped in
// between left an approval no gate had checked, and resuming used to pass it
// straight to human review.
describe('resuming a build that QA already approved', () => {
  async function writeApprovedBuild(): Promise<void> {
    await writeFile(join(specDir, 'implementation_plan.json'), JSON.stringify({
      feature: 'f',
      workflow_type: 'feature',
      phases: [{ id: 'p1', name: 'Build', subtasks: [{ id: 's1', description: 'Do it', status: 'completed' }] }],
      qa_signoff: { status: 'approved', timestamp: new Date().toISOString(), qa_session: 1, issues_found: [] },
    }, null, 2));
    await writeFile(join(specDir, 'qa_report.md'), 'Status: PASSED');
  }

  function orchestrator(verifyGate?: VerifyGate) {
    const agents: string[] = [];
    const fixRequestsSeen: string[] = [];
    const runSession = vi.fn(async (config: SessionRunConfig) => {
      agents.push(config.agentType);
      if (config.agentType === 'qa_reviewer') {
        await writeFile(join(specDir, 'qa_report.md'), 'Status: PASSED');
      } else {
        fixRequestsSeen.push(await fixRequest());
      }
      return completed;
    });
    const o = new BuildOrchestrator({
      specDir, projectDir: specDir, generatePrompt: async () => 'prompt', runSession, verifyGate,
    });
    return { run: () => o.run(), agents, fixRequestsSeen };
  }

  function qaLoop(verifyGate?: VerifyGate) {
    const agents: string[] = [];
    const fixRequestsSeen: string[] = [];
    const loop = new QALoop({
      specDir,
      projectDir: specDir,
      maxIterations: 5,
      verifyGate,
      generatePrompt: async () => 'prompt',
      runSession: async (cfg: QASessionRunConfig) => {
        agents.push(cfg.agentType);
        if (cfg.agentType === 'qa_reviewer') {
          const plan = JSON.parse(await readFile(join(specDir, 'implementation_plan.json'), 'utf-8'));
          plan.qa_signoff = { status: 'approved', timestamp: new Date().toISOString(), qa_session: 2, issues_found: [] };
          await writeFile(join(specDir, 'implementation_plan.json'), JSON.stringify(plan, null, 2));
        } else {
          fixRequestsSeen.push(await fixRequest());
        }
        return completed;
      },
    });
    return { run: () => loop.run(), agents, fixRequestsSeen };
  }

  beforeEach(writeApprovedBuild);

  describe('BuildOrchestrator', () => {
    it('runs the gate and completes without another review when it passes', async () => {
      const verifyGate = gateSequence([PASSED]);
      const { run, agents } = orchestrator(verifyGate);

      expect((await run()).success).toBe(true);
      expect(verifyGate).toHaveBeenCalledTimes(1);
      expect(agents).toEqual([]);
    });

    it('sends a gate failure straight to the fixer, then reviews and gates again', async () => {
      const verifyGate = gateSequence([FAILED, PASSED]);
      const { run, agents, fixRequestsSeen } = orchestrator(verifyGate);

      expect((await run()).success).toBe(true);
      expect(agents).toEqual(['qa_fixer', 'qa_reviewer']);
      expect(verifyGate).toHaveBeenCalledTimes(3);
      expect(fixRequestsSeen[0]).toContain('npm run typecheck');
      expect(await exists(join(specDir, 'QA_FIX_REQUEST.md'))).toBe(false);
    });

    it('completes at once without a gate, as before', async () => {
      const { run, agents } = orchestrator();
      expect((await run()).success).toBe(true);
      expect(agents).toEqual([]);
    });
  });

  describe('QALoop', () => {
    it('runs the gate and approves without another review when it passes', async () => {
      const verifyGate = gateSequence([PASSED]);
      const { run, agents } = qaLoop(verifyGate);

      expect((await run()).approved).toBe(true);
      expect(verifyGate).toHaveBeenCalledTimes(1);
      expect(agents).toEqual([]);
    });

    it('turns a gate failure into a fix request, then fixes, reviews and gates again', async () => {
      const verifyGate = gateSequence([FAILED, PASSED]);
      const { run, agents, fixRequestsSeen } = qaLoop(verifyGate);

      expect((await run()).approved).toBe(true);
      expect(agents).toEqual(['qa_fixer', 'qa_reviewer']);
      expect(verifyGate).toHaveBeenCalledTimes(3);
      expect(fixRequestsSeen[0]).toContain('npm run typecheck');
      expect(await exists(join(specDir, 'QA_FIX_REQUEST.md'))).toBe(false);
    });

    it('does not approve when the gate fails and the fixer does not complete', async () => {
      const verifyGate = gateSequence([FAILED]);
      const loop = new QALoop({
        specDir, projectDir: specDir, maxIterations: 5, verifyGate,
        generatePrompt: async () => 'prompt',
        runSession: async () => ({ ...completed, outcome: 'error' }),
      });

      expect((await loop.run()).approved).toBe(false);
      const plan = JSON.parse(await readFile(join(specDir, 'implementation_plan.json'), 'utf-8'));
      expect(plan.qa_signoff.status).toBe('rejected');
      expect(await exists(join(specDir, 'QA_FIX_REQUEST.md'))).toBe(true);
    });

    it('approves at once without a gate, as before', async () => {
      const { run, agents } = qaLoop();
      expect((await run()).approved).toBe(true);
      expect(agents).toEqual([]);
    });
  });
});

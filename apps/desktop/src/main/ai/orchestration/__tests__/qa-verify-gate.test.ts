/**
 * zeenha fork: an LLM approval only stands when the verify gate passes. Both QA
 * paths (the build orchestrator's QA phase and the standalone QA loop) must turn
 * a gate failure into a rejection that the fixer then works on.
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
import type { VerifyGateFacts, VerifyGateResult } from '../verify-gate';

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
const PASSED: VerifyGateResult = { status: 'passed', base: 'origin/main', baseMerged: true, notes: [], facts };

function gateSequence(results: VerifyGateResult[]) {
  return vi.fn(async () => results.shift() ?? PASSED);
}

function recordingGate(gate: () => Promise<VerifyGateResult>) {
  return createEvidenceRecordingGate(gate, {
    specDirs: [specDir],
    configFingerprint: computeVerificationConfigFingerprint({ commands: [COMMAND], baseBranch: 'main' }),
    commandCount: 1,
    readTaskHead: async () => facts.taskHead,
    log: vi.fn(),
  });
}

describe('BuildOrchestrator QA phase with the verify gate', () => {
  function build(verifyGate?: () => Promise<VerifyGateResult>) {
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
    const logs: string[] = [];
    const orchestrator = new BuildOrchestrator({
      specDir, projectDir: specDir, generatePrompt: async () => 'prompt', runSession, verifyGate,
    });
    orchestrator.on('log', (m: string) => logs.push(m));
    const runQA = () => (orchestrator as unknown as { runQAPhase(): Promise<{ success: boolean; error?: string }> }).runQAPhase();
    return { runQA, agents, fixRequestsSeen, logs };
  }

  it('sends a gate failure to the fixer even though the reviewer approved', async () => {
    const verifyGate = gateSequence([FAILED, PASSED]);
    const { runQA, agents, fixRequestsSeen, logs } = build(recordingGate(verifyGate));

    expect(await runQA()).toEqual({ success: true });
    expect(agents).toEqual(['qa_reviewer', 'qa_fixer', 'qa_reviewer']);
    expect(verifyGate).toHaveBeenCalledTimes(2);
    expect(fixRequestsSeen[0]).toContain('npm run typecheck');
    expect(fixRequestsSeen[0]).toContain('error TS2322');
    expect(logs.some((l) => l.startsWith('Verify gate failed'))).toBe(true);
    expect(await exists(join(specDir, 'QA_FIX_REQUEST.md'))).toBe(false);
    expect(await readVerificationEvidence(specDir)).toMatchObject({
      kind: 'ok', record: { state: 'passed', testedTree: facts.testedTree },
    });
  });

  it('fails the build, leaving no approving report, when the gate keeps failing', async () => {
    const { runQA, agents } = build(recordingGate(gateSequence([FAILED, FAILED, FAILED])));

    expect(await runQA()).toEqual({ success: false, error: 'QA review failed after maximum fix cycles' });
    expect(agents).toEqual(['qa_reviewer', 'qa_fixer', 'qa_reviewer', 'qa_fixer', 'qa_reviewer']);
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

  async function runLoop(verifyGate: (() => Promise<VerifyGateResult>) | undefined, maxIterations = 5) {
    const agents: string[] = [];
    const fixRequestsSeen: string[] = [];
    const loop = new QALoop({
      specDir,
      projectDir: specDir,
      maxIterations,
      verifyGate,
      generatePrompt: async () => 'prompt',
      runSession: async (cfg: QASessionRunConfig) => {
        agents.push(cfg.agentType);
        if (cfg.agentType === 'qa_reviewer') await approve();
        else fixRequestsSeen.push(await fixRequest());
        return completed;
      },
    });
    const outcome = await loop.run();
    return { outcome, agents, fixRequestsSeen };
  }

  beforeEach(writePlan);

  it('flips an approval to a rejection, runs the fixer, then approves once the gate passes', async () => {
    const verifyGate = gateSequence([FAILED, PASSED]);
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

  it('does not leave an approved signoff behind when it stops on a gate failure', async () => {
    const { outcome } = await runLoop(recordingGate(gateSequence([FAILED])), 1);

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
    expect(verifyGate).toHaveBeenCalledTimes(2);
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

  function orchestrator(verifyGate?: () => Promise<VerifyGateResult>) {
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

  function qaLoop(verifyGate?: () => Promise<VerifyGateResult>) {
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
      expect(verifyGate).toHaveBeenCalledTimes(2);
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
      expect(verifyGate).toHaveBeenCalledTimes(2);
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

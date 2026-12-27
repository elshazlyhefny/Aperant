/**
 * zeenha fork: a task needed the user's choice. Its coders said so and changed
 * nothing, but every subtask was marked completed and QA rejected it three times.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDecision, readDecisionRequest } from '../../../../shared/utils/owner-decision';
import { findOpenTaskDecision } from '../../../ipc-handlers/task/open-decision';
import type { SessionResult } from '../../session/types';
import { BuildOrchestrator, type SessionRunConfig } from '../build-orchestrator';

const question = 'What if Google returns no email?';
const needs_decision = { question, options: [{ value: 'Refuse', effect: 'Connect again' }, 'Keep'], recommended: 'Refuse' };
const subtask = (status: string, extra = {}) => ({ id: 's1', title: 'Do', description: 'Do', status, ...extra });
const phases = (status = 'pending', extra = {}) => [{ id: 'p1', name: 'Build', subtasks: [subtask(status, extra)] }];
const done: SessionResult = {
  outcome: 'completed', stepsExecuted: 3, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  messages: [], durationMs: 0, toolCallCount: 3,
};

let root: string;
let mainSpecDir: string;
let specDir: string;
const put = (dir: string, file: string, data: unknown) =>
  writeFile(join(dir, file), typeof data === 'string' ? data : JSON.stringify(data));
const plan = async () => JSON.parse(await readFile(join(specDir, 'implementation_plan.json'), 'utf-8'));
const answer = (value: string) =>
  put(mainSpecDir, 'task_metadata.json', { ownerDecisions: [{ question, answer: value }] });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'owner-decision-'));
  mainSpecDir = join(root, 'specs', '601-calendar');
  specDir = join(root, 'worktree', 'specs', '601-calendar');
  for (const dir of [mainSpecDir, specDir]) {
    await mkdir(dir, { recursive: true });
    await put(dir, 'spec.md', '# Calendar\n\n**Decision: _not recorded_**\n');
  }
});
afterEach(() => rm(root, { recursive: true, force: true }));

/** Runs a build and stops it once QA is reached. */
async function build(onSession: (config: SessionRunConfig) => Promise<SessionResult>) {
  const abort = new AbortController();
  const runSession = vi.fn(async (config: SessionRunConfig) => {
    if (config.agentType.startsWith('qa')) {
      abort.abort();
      return { ...done, outcome: 'cancelled' as const };
    }
    return onSession(config);
  });
  const outcome = await new BuildOrchestrator({
    specDir, sourceSpecDir: mainSpecDir, projectDir: root, generatePrompt: async () => 'prompt', runSession, abortSignal: abort.signal,
  }).run();
  return { outcome, agents: runSession.mock.calls.map(([c]) => c.agentType) };
}

describe('a plan that needs the user to decide', () => {
  it('stops before any session and names the question', async () => {
    await put(specDir, 'implementation_plan.json', { feature: 'f', needs_decision, phases: phases() });
    const { outcome, agents } = await build(async () => done);
    expect(agents).toEqual([]);
    expect(outcome).toMatchObject({ success: false, codingStarted: false });
    expect(outcome.error).toContain(`${question} (Refuse / Keep)`);
    expect((await plan()).phases[0].subtasks[0].status).toBe('pending');
  });

  it('codes once answered, with the answer in both specs, written once', async () => {
    await put(specDir, 'implementation_plan.json', { feature: 'f', needs_decision, phases: phases() });
    await answer('Refuse');
    const stopped = { ...done, outcome: 'cancelled' as const };
    expect((await build(async () => stopped)).agents).toEqual(['coder']);
    await build(async () => stopped);
    for (const dir of [specDir, mainSpecDir]) {
      const spec = await readFile(join(dir, 'spec.md'), 'utf-8');
      expect(spec.split("**The owner's answer:** Refuse")).toHaveLength(2);
      expect(spec.split('## Owner Decisions')).toHaveLength(2);
    }
  });

  it('stops after planning when the plan came back as structured output', async () => {
    const { outcome, agents } = await build(async () => {
      await put(specDir, 'implementation_plan.json', { feature: 'f', needs_decision, phases: phases() });
      return { ...done, structuredOutput: { feature: 'f', workflow_type: 'feature', phases: phases() } };
    });
    expect(agents).toEqual(['planner']);
    expect(outcome.error).toContain(question);
  });
});

describe('a coder that marks its subtask blocked', () => {
  const block = (extra = {}) => async () => {
    await put(specDir, 'implementation_plan.json', { feature: 'f', phases: phases('blocked', { notes: 'No API key' }), ...extra });
    return done;
  };

  it('stops the build instead of completing the subtask', async () => {
    await put(specDir, 'implementation_plan.json', { feature: 'f', phases: phases() });
    const { outcome, agents } = await build(block());
    expect(agents).toEqual(['coder']);
    expect(outcome.error).toBe('Subtask s1 is blocked: No API key');
    expect((await plan()).phases[0].subtasks[0].status).toBe('blocked');
  });

  it('asks the user when it left a question, and tries the subtask again after the answer', async () => {
    await put(specDir, 'implementation_plan.json', { feature: 'f', phases: phases() });
    expect((await build(block({ needs_decision }))).outcome.error).toContain(question);
    await answer('Refuse');
    expect((await build(async () => done)).agents).toEqual(['coder', 'qa_reviewer']);
    expect((await plan()).phases[0].subtasks[0].status).toBe('completed');
  });
});

describe('reading the question', () => {
  it('skips badly written options and a request without a question', () => {
    expect(readDecisionRequest({ needs_decision: { options: ['a'] } })).toBeNull();
    expect(readDecisionRequest({ needs_decision: { question: 'Q', options: [null, 7, { value: ' ' }, 'a'] } }))
      .toEqual({ question: 'Q', options: [{ value: 'a' }] });
  });

  it('is open until that same question has an answer', () => {
    expect(openDecision({ needs_decision }, { ownerDecisions: [{ question: 'Other', answer: 'x' }] })?.question).toBe(question);
    expect(openDecision({ needs_decision }, { ownerDecisions: [{ question, answer: 'Keep' }] })).toBeNull();
  });

  it('finds it in the worktree plan, or in the main plan when there is no worktree', async () => {
    await put(specDir, 'implementation_plan.json', { needs_decision });
    await put(mainSpecDir, 'implementation_plan.json', { phases: [] });
    expect(findOpenTaskDecision([mainSpecDir, specDir])?.question).toBe(question);
    expect(findOpenTaskDecision([mainSpecDir])).toBeNull();
    await answer('Refuse');
    expect(findOpenTaskDecision([mainSpecDir, specDir])).toBeNull();
  });
});

/**
 * zeenha fork: a task needed another, unmerged task. Its planner said so, and the
 * build still ran nine coder sessions that could only report the blocker.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionResult } from '../../session/types';
import { BuildOrchestrator, type SessionRunConfig } from '../build-orchestrator';
import { findOpenBlockers, readPlanBlockers } from '../plan-blockers';

const OTHER = '506-lookup';
let root: string;
let mainSpecDir: string;
let specDir: string;

const writePlan = async (dir: string, plan: unknown) => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'implementation_plan.json'), JSON.stringify(plan));
};
const otherIs = (status: string) => writePlan(join(root, 'specs', OTHER), { status, phases: [] });
const phases = [{ id: 'p1', name: 'Build', subtasks: [{ id: 's1', title: 'Do', description: 'Do', status: 'pending' }] }];
const blocked_by = [{ spec_id: OTHER, reason: 'adds findByName()' }];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'plan-blockers-'));
  mainSpecDir = join(root, 'specs', '507-caller');
  specDir = join(root, 'worktree', 'specs', '507-caller');
  await writePlan(mainSpecDir, { status: 'in_progress', phases: [] });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const stopped: SessionResult = {
  outcome: 'error', stepsExecuted: 0, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  messages: [], durationMs: 0, toolCallCount: 0, error: { code: 'x', message: 'stopped', retryable: false },
};

/** Runs a build whose first session is `onSession`; the build is cancelled after a coder session. */
async function build(onSession: (config: SessionRunConfig) => Promise<SessionResult> = async () => stopped) {
  const abort = new AbortController();
  const runSession = vi.fn(async (config: SessionRunConfig) => {
    if (config.agentType === 'coder') abort.abort();
    return onSession(config);
  });
  const outcome = await new BuildOrchestrator({
    specDir, sourceSpecDir: mainSpecDir, projectDir: root, generatePrompt: async () => 'prompt', runSession, abortSignal: abort.signal,
  }).run();
  return { outcome, agents: runSession.mock.calls.map(([c]) => c.agentType) };
}

describe('a build whose plan is blocked by another task', () => {
  it('stops before any coder session while that task is not Done', async () => {
    await writePlan(specDir, { feature: 'f', blocked_by, phases });
    for (const status of ['human_review', 'pr_created', 'in_progress']) {
      await otherIs(status);
      const { outcome, agents } = await build();
      expect(agents).toEqual([]);
      expect(outcome).toMatchObject({ success: false, codingStarted: false });
      expect(outcome.error).toContain(`${OTHER} (adds findByName())`);
    }
  });

  it('starts coding once that task is Done', async () => {
    await writePlan(specDir, { feature: 'f', blocked_by, phases });
    await otherIs('done');
    expect((await build()).agents).toEqual(['coder']);
  });

  it('stops right after planning, also when the plan came back as structured output', async () => {
    await writePlan(specDir, { feature: 'f', phases: [] });
    await otherIs('human_review');
    const { outcome, agents } = await build(async () => {
      await writePlan(specDir, { feature: 'f', blocked_by, phases });
      return { ...stopped, outcome: 'completed', error: undefined, structuredOutput: { feature: 'f', workflow_type: 'feature', phases } };
    });
    expect(agents).toEqual(['planner']);
    expect(outcome.error).toContain(OTHER);
    expect(await readFile(join(specDir, 'implementation_plan.json'), 'utf-8')).toContain('blocked_by');
  });
});

describe('findOpenBlockers', () => {
  it('accepts the spec number alone', async () => {
    await writePlan(specDir, { blocked_by: ['506'] });
    await otherIs('human_review');
    expect(await findOpenBlockers(specDir, mainSpecDir)).toEqual([{ specId: OTHER }]);
  });

  it('ignores the task itself and a task that does not exist', async () => {
    await writePlan(specDir, { blocked_by: ['507-caller', '999-gone'] });
    expect(await findOpenBlockers(specDir, mainSpecDir)).toEqual([]);
  });
});

describe('readPlanBlockers', () => {
  it('skips badly written entries', () => {
    expect(readPlanBlockers(null)).toEqual([]);
    expect(readPlanBlockers({ blocked_by: 'x' })).toEqual([]);
    expect(readPlanBlockers({ blocked_by: [null, 7, {}, { spec_id: ' ' }, { spec_id: 'a', reason: 3 }] })).toEqual([{ specId: 'a' }]);
  });
});

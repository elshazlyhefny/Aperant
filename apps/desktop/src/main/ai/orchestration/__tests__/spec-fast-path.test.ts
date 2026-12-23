import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SessionResult } from '../../session/types';
import { fastPathReason, planningSharesSpecProvider, type FastPathMetadata } from '../spec-fast-path';
import { SpecOrchestrator, type SpecOrchestratorConfig, type SpecSessionRunConfig } from '../spec-orchestrator';

describe('fastPathReason', () => {
  it.each<[string, FastPathMetadata, string?]>([
    ['documentation idea', { ideationType: 'documentation_gaps', category: 'documentation', estimatedEffort: 'medium' }],
    ['documentation task with no size', { category: 'documentation' }],
    ['documentation about payments', { category: 'documentation', affectedFiles: ['docs/payments/README.md'] }, 'Document the auth flow'],
    ['small idea', { category: 'refactoring', estimatedEffort: 'small', codeQualitySeverity: 'minor' }, 'Split the date helper'],
    ['trivial manual task', { category: 'feature', complexity: 'trivial' }, 'Show the author name'],
  ])('takes the fast path: %s', (_name, metadata, description) => {
    expect(fastPathReason(metadata, description)).toEqual(expect.any(String));
  });

  it.each<[string, FastPathMetadata | null, string?]>([
    ['no metadata', null],
    ['no size', { category: 'feature' }],
    ['medium effort', { category: 'feature', estimatedEffort: 'medium' }],
    ['security idea', { ideationType: 'security_hardening', estimatedEffort: 'small' }],
    ['security category', { category: 'security', complexity: 'trivial' }],
    ['high impact', { category: 'performance', estimatedEffort: 'small', impact: 'high' }],
    ['critical impact on documentation', { category: 'documentation', impact: 'critical' }],
    ['major severity', { category: 'refactoring', estimatedEffort: 'small', codeQualitySeverity: 'major' }],
    ['migration file', { estimatedEffort: 'small', affectedFiles: ['database/migrations/2026_add_index.php'] }],
    ['auth file', { estimatedEffort: 'small', affectedFiles: ['app/Http/AuthController.php'] }],
    ['payment wording', { estimatedEffort: 'small' }, 'Fix the payment link label'],
    ['larger size chosen by the user', { category: 'documentation', complexity: 'large' }],
    ['large documentation effort', { category: 'documentation', estimatedEffort: 'large' }],
  ])('leaves it to the assessment: %s', (_name, metadata, description) => {
    expect(fastPathReason(metadata, description)).toBeNull();
  });
});

describe('planningSharesSpecProvider', () => {
  it('compares the routed providers, falling back to the task provider', () => {
    expect(planningSharesSpecProvider({ phaseProviders: { spec: 'anthropic', planning: 'anthropic' } })).toBe(true);
    expect(planningSharesSpecProvider({ provider: 'openai', phaseProviders: { planning: 'openai' } })).toBe(true);
    expect(planningSharesSpecProvider({ phaseProviders: { spec: 'openai', planning: 'anthropic' } })).toBe(false);
    expect(planningSharesSpecProvider({ phaseProviders: { planning: 'anthropic' } })).toBe(false);
    expect(planningSharesSpecProvider(null)).toBe(false);
  });
});

describe('SpecOrchestrator fast path', () => {
  let dir: string;
  let sessions: SpecSessionRunConfig[];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aperant-fast-path-'));
    sessions = [];
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const PLAN = JSON.stringify({
    feature: 'Demo',
    phases: [{ id: 'p1', name: 'Implement', subtasks: [{ id: 's1', description: 'Do it', status: 'pending' }] }],
  });
  async function run(over: Partial<SpecOrchestratorConfig>) {
    const outcome = await new SpecOrchestrator({
      specDir: dir,
      projectDir: dir,
      taskDescription: 'Describe the queue settings',
      generatePrompt: async () => 'prompt',
      runSession: async (config): Promise<SessionResult> => {
        sessions.push(config);
        if (config.specPhase === 'complexity_assessment') {
          await writeFile(join(dir, 'complexity_assessment.json'), JSON.stringify({ complexity: 'simple', confidence: 0.9, reasoning: 'r' }));
        }
        await writeFile(join(dir, 'spec.md'), `# Spec ${sessions.length}`);
        await writeFile(join(dir, 'context.json'), '{}');
        await writeFile(join(dir, 'requirements.json'), '{}');
        await writeFile(join(dir, 'implementation_plan.json'), PLAN);
        return {
          outcome: 'completed', stepsExecuted: 1, durationMs: 1, toolCallCount: 1, messages: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        } as SessionResult;
      },
      ...over,
    }).run();
    expect(outcome.success).toBe(true);
    return sessions.map((s) => s.specPhase);
  }

  it('runs a routed documentation task in two sessions, planning on the planning connection', async () => {
    const phases = await run({
      taskMetadata: { category: 'documentation' }, separatePlanning: true, planningSharesSpecProvider: true,
    });
    expect(phases).toEqual(['quick_spec', 'validation']);
    expect(sessions.map((s) => s.phase)).toEqual(['planning', 'spec']);
    // launchTask reads this file as the sign that the spec pipeline already ran.
    expect(JSON.parse(await readFile(join(dir, 'complexity_assessment.json'), 'utf-8'))).toMatchObject({ complexity: 'simple' });
  });

  it('still splits the plan out when planning is routed to another provider', async () => {
    expect(await run({ taskMetadata: { category: 'documentation' }, separatePlanning: true })).toEqual([
      'discovery', 'requirements', 'spec_writing', 'planning', 'validation',
    ]);
  });

  it('assesses a task whose user-chosen size is larger, whatever its wording', async () => {
    const phases = await run({ taskDescription: 'Fix typo in title', taskMetadata: { category: 'documentation', complexity: 'large' } });
    expect(phases[0]).toBe('complexity_assessment');
  });

  it('lets an explicit tier win over the fast path', async () => {
    const phases = await run({ taskMetadata: { category: 'documentation' }, complexityOverride: 'standard' });
    expect(phases).toEqual(['discovery', 'requirements', 'spec_writing', 'planning', 'validation']);
  });
});

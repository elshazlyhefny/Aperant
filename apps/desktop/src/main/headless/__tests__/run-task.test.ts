import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const mockCreateWorktree = vi.fn();
const mockResolveAuth = vi.fn();

vi.mock('../../ai/worktree/worktree-manager', () => ({
  createOrGetWorktree: (...args: unknown[]) => mockCreateWorktree(...args),
}));
vi.mock('../auth', () => ({
  resolveHeadlessAuth: (...args: unknown[]) => mockResolveAuth(...args),
  resolveHeadlessPhaseFallback: async () => null,
}));
vi.mock('../../ai/prompts/prompt-loader', () => ({
  tryLoadPrompt: () => 'PLANNER PROMPT',
}));
// zeenha fork: no real memory database or embedding detection in these tests.
const mockOpenMemoryClient = vi.fn();
const mockMemoryStore = vi.fn();
vi.mock('../../ai/memory/db', () => ({
  openLocalMemoryClient: (...args: unknown[]) => mockOpenMemoryClient(...args),
}));
vi.mock('../../ai/memory/create-memory-service', () => ({
  createMemoryService: async () => ({
    service: { store: mockMemoryStore, search: vi.fn().mockResolvedValue([]) },
    embeddingProvider: 'none',
    retrieval: { mode: 'keyword', provider: 'none', reason: 'ollama_unreachable' },
  }),
}));

import type { TaskVerificationEvidenceView } from '../../../shared/types/verification-evidence';
import { taskAgentPreset, taskPhaseMetadata } from '../../../shared/utils/task-agent';
import { readDeliveryReceipts } from '../../delivery-receipts';
import { closeHeadlessMemoryDatabases } from '../memory';
import {
  computeVerificationConfigFingerprint,
  startedEvidence,
  writeVerificationEvidence,
} from '../../ai/orchestration/verification-evidence';
import * as repoConfig from '../../ai/worktree/project-repo-config';
import { classifyRun } from '../outcome';
import { runHeadlessTask, runHeadlessTaskDetailed } from '../run-task';
import { readHeadlessRateLimits } from '../rate-limit-state';
import type { HeadlessBridge, HeadlessRunOptions } from '../run-task';
import type { WorkerBridgeCoreOptions } from '../../ai/agent/worker-bridge-core';

const SECRET = 'sk-ant-super-secret-key';

class FakeBridge extends EventEmitter implements HeadlessBridge {
  spawn = vi.fn();
  terminate = vi.fn().mockResolvedValue(undefined);
}

let projectDir: string;
let out: string[];
let err: string[];
let bridge: FakeBridge;

function makeSpec(id = '001-demo'): string {
  const dir = path.join(projectDir, '.auto-claude', 'specs', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'spec.md'), '# Demo\n');
  return dir;
}

function runOptions(overrides: Partial<HeadlessRunOptions> = {}): HeadlessRunOptions {
  return {
    projectPath: projectDir,
    spec: '001-demo',
    workerPath: '/fake/worker.js',
    createBridge: () => bridge,
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    ...overrides,
  };
}

function run(overrides: Partial<HeadlessRunOptions> = {}) {
  return runHeadlessTask(runOptions(overrides));
}

/** Make spawn() drive the bridge with the given events, then exit. */
function script(events: Array<Record<string, unknown>>, code = 0) {
  bridge.spawn.mockImplementation(() => {
    setImmediate(() => {
      for (const e of events) bridge.emit('task-event', '001-demo', e);
      bridge.emit('exit', '001-demo', code, 'task-execution');
    });
  });
}

beforeEach(() => {
  projectDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'headless-run-')));
  execFileSync('git', ['init', '-q'], { cwd: projectDir });
  out = [];
  err = [];
  bridge = new FakeBridge();
  mockCreateWorktree.mockReset();
  mockResolveAuth.mockReset();
  mockCreateWorktree.mockImplementation(async () => {
    const worktreePath = path.join(projectDir, '.auto-claude/worktrees/tasks/001-demo');
    return { worktreePath, branch: 'auto-claude/001-demo' };
  });
  mockResolveAuth.mockResolvedValue({
    auth: { apiKey: SECRET },
    provider: 'anthropic',
    modelId: 'claude-sonnet-4-5',
  });
});

afterEach(async () => {
  await closeHeadlessMemoryDatabases();
  rmSync(projectDir, { recursive: true, force: true });
});

describe('runHeadlessTask', () => {
  it('returns 0 on QA_PASSED and prints worktree and branch', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED' }]);
    expect(await run()).toBe(0);
    const text = out.join('');
    expect(text).toContain('branch=auto-claude/001-demo');
    expect(text).toContain('worktree=');
    expect(mockCreateWorktree).toHaveBeenCalledOnce();
    const config = bridge.spawn.mock.calls[0][0];
    expect(config.session.agentType).toBe('build_orchestrator');
    expect(config.session.maxSteps).toBe(1000);
    expect(config.session.systemPrompt).toBe('PLANNER PROMPT');
    expect(config.session.toolContext.securityProfile.prOnlyLanding).toBe(true);
    expect(config.session.sourceSpecDir).toBe(path.join(projectDir, '.auto-claude/specs/001-demo'));
  });

  it('returns 2 on QA_MAX_ITERATIONS', async () => {
    makeSpec();
    script([{ type: 'QA_MAX_ITERATIONS' }]);
    expect(await run()).toBe(2);
  });

  it('returns 1 when planning failed', async () => {
    makeSpec();
    script([{ type: 'PLANNING_FAILED', error: 'no plan' }]);
    expect(await run()).toBe(1);
  });

  it('returns 1 when spawn throws', async () => {
    makeSpec();
    bridge.spawn.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(await run()).toBe(1);
  });

  it('returns 1 for a missing spec and creates no worktree', async () => {
    expect(await run()).toBe(1);
    expect(mockCreateWorktree).not.toHaveBeenCalled();
    expect(err.join('')).toContain('Spec not found');
  });

  it('returns 1 without credentials and creates no worktree', async () => {
    makeSpec();
    mockResolveAuth.mockRejectedValue(new Error('No credentials found.'));
    expect(await run()).toBe(1);
    expect(mockCreateWorktree).not.toHaveBeenCalled();
    expect(bridge.spawn).not.toHaveBeenCalled();
  });

  it('fails when the worktree cannot be created, with no fallback', async () => {
    makeSpec();
    mockCreateWorktree.mockRejectedValue(new Error('git exploded'));
    expect(await run()).toBe(1);
    expect(bridge.spawn).not.toHaveBeenCalled();
    expect(err.join('')).toContain("Could not create the task's git worktree");
  });

  it('fails outside a git repository', async () => {
    const plain = realpathSync(mkdtempSync(path.join(tmpdir(), 'headless-nogit-')));
    try {
      expect(await run({ projectPath: plain })).toBe(1);
      expect(mockCreateWorktree).not.toHaveBeenCalled();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('terminates the bridge on a signal and exits 1', async () => {
    makeSpec();
    bridge.spawn.mockImplementation(() => {
      setImmediate(() => process.emit('SIGTERM'));
    });
    const before = process.listenerCount('SIGTERM');
    expect(await run()).toBe(1);
    expect(bridge.terminate).toHaveBeenCalledOnce();
    expect(err.join('')).toContain('aborted by SIGTERM');
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('never writes the api key to out or err', async () => {
    makeSpec();
    bridge.spawn.mockImplementation(() => {
      setImmediate(() => {
        bridge.emit('log', '001-demo', `using key ${SECRET}`);
        bridge.emit('error', '001-demo', `bad key ${SECRET}`);
        bridge.emit('task-event', '001-demo', { type: 'PLANNING_FAILED', error: `key ${SECRET}` });
        bridge.emit('exit', '001-demo', 1, 'task-execution');
      });
    });
    await run({ json: true, verbose: true });
    expect(out.join('')).not.toContain(SECRET);
    expect(err.join('')).not.toContain(SECRET);
  });

  it('terminates the bridge when the abort signal fires', async () => {
    makeSpec();
    const controller = new AbortController();
    bridge.spawn.mockImplementation(() => {
      setImmediate(() => controller.abort('cancelled'));
    });
    const result = await runHeadlessTaskDetailed({
      projectPath: projectDir,
      spec: '001-demo',
      workerPath: '/fake/worker.js',
      createBridge: () => bridge,
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      signal: controller.signal,
      handleProcessSignals: false,
    });
    expect(bridge.terminate).toHaveBeenCalledOnce();
    expect(result.aborted).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(err.join('')).toContain('aborted by cancelled');
  });

  it('handles an already-aborted signal after spawning', async () => {
    makeSpec();
    const controller = new AbortController();
    controller.abort();
    const result = await runHeadlessTaskDetailed({
      projectPath: projectDir,
      spec: '001-demo',
      workerPath: '/fake/worker.js',
      createBridge: () => bridge,
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      signal: controller.signal,
    });
    expect(bridge.spawn).toHaveBeenCalledOnce();
    expect(bridge.terminate).toHaveBeenCalledOnce();
    expect(result.aborted).toBe(true);
  });

  it('adds no process signal listeners when handleProcessSignals is false', async () => {
    makeSpec();
    const sigint = process.listenerCount('SIGINT');
    const sigterm = process.listenerCount('SIGTERM');
    let during: number[] = [];
    bridge.spawn.mockImplementation(() => {
      during = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
      setImmediate(() => {
        bridge.emit('task-event', '001-demo', { type: 'QA_PASSED' });
        bridge.emit('exit', '001-demo', 0, 'task-execution');
      });
    });
    expect(await run({ handleProcessSignals: false })).toBe(0);
    expect(during).toEqual([sigint, sigterm]);
  });

  // zeenha fork: headless records rate limits where its own auth reads them back.
  it('records a rate limit on the account the run used', async () => {
    makeSpec();
    mockResolveAuth.mockResolvedValue({
      auth: { apiKey: SECRET },
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      accountId: 'acc1',
    });
    const reset = Date.now() + 3_600_000;
    let bridgeOptions: WorkerBridgeCoreOptions | undefined;
    bridge.spawn.mockImplementation(() => {
      setImmediate(async () => {
        await bridgeOptions?.recordRateLimit?.('acc1', reset);
        bridge.emit('exit', '001-demo', 1, 'task-execution');
      });
    });
    await run({ createBridge: (options) => { bridgeOptions = options; return bridge; } });

    expect(mockResolveAuth.mock.calls[0][3]).toBe(projectDir);
    expect(bridge.spawn.mock.calls[0][0].accountId).toBe('acc1');
    const limits = readHeadlessRateLimits(projectDir);
    expect(limits.acc1).toHaveLength(1);
    expect(new Date(limits.acc1[0].resetAt).getTime()).toBe(reset);
  });

  // zeenha fork: a phase retried after a rate limit skips the accounts the bridge excludes.
  it('passes the bridge exclusions to phase routing', async () => {
    const specDir = makeSpec();
    writeFileSync(path.join(specDir, 'task_metadata.json'), JSON.stringify({
      provider: 'anthropic', model: 'sonnet', phaseProviders: { planning: 'anthropic' },
    }));
    const config = {
      providerAccounts: [
        { id: 'acc1', provider: 'anthropic', authType: 'api-key', apiKey: 'key-one', isActive: true, name: 'a', billingModel: 'subscription' },
        { id: 'acc2', provider: 'anthropic', authType: 'api-key', apiKey: 'key-two', isActive: true, name: 'b', billingModel: 'subscription' },
      ],
      globalPriorityOrder: ['acc1', 'acc2'],
    } as never;
    script([{ type: 'QA_PASSED' }]);
    await run({ config });

    const executorConfig = bridge.spawn.mock.calls[0][0];
    expect((await executorConfig.resolvePhaseConnection('planning')).accountId).toBe('acc1');
    expect((await executorConfig.resolvePhaseConnection('planning', ['acc1'])).accountId).toBe('acc2');
  });

  it('returns detailed result fields', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED' }]);
    const result = await runHeadlessTaskDetailed({
      projectPath: projectDir,
      spec: '001-demo',
      workerPath: '/fake/worker.js',
      createBridge: () => bridge,
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
    });
    expect(result).toMatchObject({
      exitCode: 0,
      specId: '001-demo',
      branch: 'auto-claude/001-demo',
      aborted: false,
    });
    expect(result.worktreePath).toContain('001-demo');
    expect(result.outcome?.exitCode).toBe(0);
  });

  it('uses a supplied config instead of loading configPath', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED' }]);
    expect(await run({ configPath: '/does/not/exist.json', config: { project: { mainBranch: 'dev' } } })).toBe(0);
    expect(mockCreateWorktree.mock.calls[0][2]).toBe('dev');
  });
});

// zeenha fork: verification evidence is an annotation, not a run verdict.
describe('runHeadlessTask verification evidence', () => {
  it('prefers the worktree copy on a tie and reports it using the effective base branch', async () => {
    const mainSpecDir = makeSpec();
    const worktreeSpecDir = path.join(projectDir, '.auto-claude', 'worktrees', 'tasks', '001-demo', '.auto-claude', 'specs', '001-demo');
    mkdirSync(worktreeSpecDir, { recursive: true });
    const baseBranch = 'release';
    const record = startedEvidence({
      runId: '00000000-0000-4000-8000-000000000001',
      startedAt: '2026-06-10T09:00:00.000Z',
      configFingerprint: computeVerificationConfigFingerprint({ baseBranch, commands: [] }),
      commandCount: 0,
      taskHead: null,
    });
    await writeVerificationEvidence([mainSpecDir], record);
    await writeVerificationEvidence([worktreeSpecDir], {
      ...record, state: 'skipped', finishedAt: '2026-06-10T09:00:01.000Z',
    });
    script([{ type: 'QA_PASSED' }]);

    const result = await runHeadlessTaskDetailed(runOptions({ baseBranch, json: true }));

    expect(result.verification).toMatchObject({ state: 'skipped', reason: null, runState: 'skipped' });
    expect(JSON.parse(out.at(-1) ?? '')).toMatchObject({
      type: 'result', kind: 'success', exitCode: 0, verification: { state: 'skipped', reason: null },
    });
  });

  it('returns unavailable/unknown on an internal resolver failure without changing the verdict', async () => {
    makeSpec();
    const events = [{ type: 'QA_MAX_ITERATIONS' }];
    script(events);
    // The explicit base flag bypasses the config read during setup.
    const readConfig = vi.spyOn(repoConfig, 'readProjectRepoConfig').mockImplementationOnce(() => {
      throw new Error('verification config read failed');
    });
    try {
      const result = await runHeadlessTaskDetailed(runOptions({ baseBranch: 'main' }));
      const expected = classifyRun({ events, exit: { code: 0 } });
      expect(readConfig).toHaveBeenCalledWith(projectDir);
      expect(result.outcome).toEqual(expected);
      expect(result.exitCode).toBe(expected.exitCode);
      expect(result.verification).toEqual({ state: 'unavailable', reason: 'unknown' });
    } finally {
      readConfig.mockRestore();
    }
  });

  it('keeps a classified run when the resolver itself throws', async () => {
    makeSpec();
    const events = [{ type: 'QA_PASSED' }];
    script(events);
    const resolveVerification = vi.fn(() => {
      throw new Error('unexpected resolver failure');
    });
    const result = await runHeadlessTaskDetailed(runOptions({ resolveVerification }));
    const expected = classifyRun({ events, exit: { code: 0 } });
    expect(resolveVerification).toHaveBeenCalledOnce();
    expect(result.outcome).toEqual(expected);
    expect(result.exitCode).toBe(expected.exitCode);
    expect(result.verification).toEqual({ state: 'unavailable', reason: 'unknown' });
    expect(out.at(-1)).toContain('verification=unavailable verification_reason=unknown');
  });

  it.each<{ verification: TaskVerificationEvidenceView; eventType: string }>([
    { verification: { state: 'verified_fresh', reason: null }, eventType: 'QA_MAX_ITERATIONS' },
    { verification: { state: 'fallback', reason: 'fetch_failed' }, eventType: 'QA_PASSED' },
    { verification: { state: 'failed', reason: 'command_failed' }, eventType: 'QA_PASSED' },
    { verification: { state: 'skipped', reason: null }, eventType: 'CODING_FAILED' },
    { verification: { state: 'unavailable', reason: 'missing' }, eventType: 'QA_PASSED' },
  ])('preserves the run verdict with verification=$verification.state', async ({ verification, eventType }) => {
    makeSpec();
    const events = [{ type: eventType }];
    script(events);
    const result = await runHeadlessTaskDetailed(runOptions({ resolveVerification: async () => verification }));
    const expected = classifyRun({ events, exit: { code: 0 } });
    expect(result.outcome).toEqual(expected);
    expect(result.exitCode).toBe(expected.exitCode);
    expect(result.verification).toEqual(verification);
  });

  it('leaves verification undefined on a setup error', async () => {
    const resolveVerification = vi.fn();
    const result = await runHeadlessTaskDetailed(runOptions({ json: true, resolveVerification }));
    expect(result.outcome?.kind).toBe('error');
    expect(result.exitCode).toBe(1);
    expect(result.verification).toBeUndefined();
    expect(resolveVerification).not.toHaveBeenCalled();
    expect(JSON.parse(out.at(-1) ?? '')).not.toHaveProperty('verification');
  });
});

// zeenha fork: a spec folder without spec.md (a scheduled task) goes through spec creation first.
describe('runHeadlessTask without spec.md', () => {
  const dir = () => path.join(projectDir, '.auto-claude', 'specs', '001-demo');

  function makePendingSpec(requirements?: Record<string, unknown>) {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(
      path.join(dir(), 'implementation_plan.json'),
      JSON.stringify({ feature: 'Nightly', status: 'queue', phases: [] })
    );
    if (requirements) writeFileSync(path.join(dir(), 'requirements.json'), JSON.stringify(requirements));
  }

  /** One bridge per spawn; the spec bridge writes spec.md when writeSpec is true. */
  function bridges(opts: { writeSpec?: boolean; specCode?: number; specPause?: string; abort?: AbortController } = {}) {
    const made: FakeBridge[] = [];
    const createBridge = () => {
      const b = new FakeBridge();
      b.spawn.mockImplementation((config: { processType: string }) => {
        setImmediate(() => {
          if (config.processType === 'spec-creation') {
            if (opts.abort) {
              opts.abort.abort('daemon stop');
              return;
            }
            if (opts.writeSpec) writeFileSync(path.join(dir(), 'spec.md'), '# Nightly from spec\n');
            if (opts.specPause) {
              b.emit('task-event', '001-demo', { type: 'PHASE_ACCOUNT_UNAVAILABLE', error: opts.specPause });
            }
            b.emit('exit', '001-demo', opts.specCode ?? 0, 'spec-creation');
          } else {
            b.emit('task-event', '001-demo', { type: 'QA_PASSED' });
            b.emit('exit', '001-demo', 0, 'task-execution');
          }
        });
      });
      made.push(b);
      return b;
    };
    return { made, createBridge };
  }

  it('runs spec creation from requirements.json, then the build', async () => {
    makePendingSpec({ task_description: 'Run the nightly checks', workflow_type: 'feature' });
    const { made, createBridge } = bridges({ writeSpec: true });
    const result = await runHeadlessTaskDetailed({
      projectPath: projectDir,
      spec: '001-demo',
      workerPath: '/fake/worker.js',
      createBridge,
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
    });

    expect(result.exitCode).toBe(0);
    expect(made).toHaveLength(2);
    const spec = made[0].spawn.mock.calls[0][0];
    expect(spec.processType).toBe('spec-creation');
    expect(spec.session.agentType).toBe('spec_orchestrator');
    expect(spec.session.specDir).toBe(dir());
    expect(spec.session.projectDir).toBe(projectDir);
    expect(spec.session.initialMessages[0].content).toContain('Task: Run the nightly checks');
    expect(made[1].spawn.mock.calls[0][0].processType).toBe('task-execution');
    expect(mockCreateWorktree).toHaveBeenCalledOnce();
    expect(out.join('')).not.toContain(SECRET);
    expect(err.join('')).not.toContain(SECRET);
  });

  it('uses the saved Codex account and phase models from scheduled spec creation through QA', async () => {
    makePendingSpec({ task_description: 'Run the nightly checks' });
    const agent = taskAgentPreset('codex', {});
    agent.phases.spec.modelId = 'gpt-6.2-astra';
    agent.phases.spec.thinkingLevel = 'xhigh';
    writeFileSync(path.join(dir(), 'task_metadata.json'), JSON.stringify(taskPhaseMetadata(agent.phases)));
    const tokenPath = path.join(projectDir, 'codex-auth.json');
    writeFileSync(tokenPath, JSON.stringify({ access_token: 'fixture', expires_at: Date.now() + 3_600_000 }));
    const { made, createBridge } = bridges({ writeSpec: true });

    expect(await run({ createBridge, config: {
      codexTokenFilePath: tokenPath,
      providerAccounts: [
        { id: 'claude', provider: 'anthropic', name: 'Claude', authType: 'api-key', billingModel: 'pay-per-use',
          createdAt: 0, updatedAt: 0, apiKey: SECRET },
        { id: 'codex', provider: 'openai', name: 'Codex', authType: 'oauth', billingModel: 'subscription',
          createdAt: 0, updatedAt: 0 },
      ],
      globalPriorityOrder: ['claude', 'codex'],
    } })).toBe(0);
    expect(mockResolveAuth).not.toHaveBeenCalled();
    const [spec, build] = made.map(b => b.spawn.mock.calls[0][0]);
    expect(await spec.resolvePhaseConnection('spec')).toMatchObject({
      accountId: 'codex', provider: 'openai', modelId: 'gpt-6.2-astra', thinkingLevel: 'xhigh',
      oauthTokenFilePath: tokenPath,
    });
    for (const phase of ['planning', 'coding', 'qa']) {
      expect(await build.resolvePhaseConnection(phase)).toMatchObject({
        accountId: 'codex', provider: 'openai', modelId: agent.phases.planning.modelId,
      });
    }
  });

  it('returns a resumable account pause when scheduled Codex spec creation cannot continue', async () => {
    makePendingSpec({ task_description: 'Run the nightly checks' });
    writeFileSync(path.join(dir(), 'task_metadata.json'), JSON.stringify(taskPhaseMetadata(taskAgentPreset('codex', {}).phases)));
    const { made, createBridge } = bridges({ specCode: 3, specPause: 'The spec phase needs a usable Codex account' });

    const result = await runHeadlessTaskDetailed(runOptions({ createBridge }));

    expect(result.outcome).toMatchObject({ accountPaused: true, reason: expect.stringContaining('Codex account') });
    expect(existsSync(path.join(dir(), 'requirements.json'))).toBe(true);
    expect(made).toHaveLength(1);
    expect(mockCreateWorktree).not.toHaveBeenCalled();
  });

  it('falls back to the plan description when requirements.json is missing', async () => {
    makePendingSpec();
    writeFileSync(
      path.join(dir(), 'implementation_plan.json'),
      JSON.stringify({ feature: 'Nightly', description: 'From the plan', status: 'queue', phases: [] })
    );
    const { made, createBridge } = bridges({ writeSpec: true });
    expect(await run({ createBridge })).toBe(0);
    expect(made[0].spawn.mock.calls[0][0].session.initialMessages[0].content).toContain('Task: From the plan');
  });

  it('refuses a folder with neither spec.md nor a task description, with a clear message', async () => {
    makePendingSpec();
    const { made, createBridge } = bridges();
    expect(await run({ createBridge })).toBe(1);
    expect(made).toHaveLength(0);
    expect(mockCreateWorktree).not.toHaveBeenCalled();
    expect(err.join('')).toContain('Spec not found');
    expect(err.join('')).toContain('no task description (requirements.json) to create it from');
  });

  it('fails without a build when spec creation writes no spec.md, and keeps the folder', async () => {
    makePendingSpec({ task_description: 'Run the nightly checks' });
    const { made, createBridge } = bridges({ writeSpec: false });
    const result = await runHeadlessTaskDetailed({
      projectPath: projectDir,
      spec: '001-demo',
      workerPath: '/fake/worker.js',
      createBridge,
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
    });
    expect(result).toMatchObject({ exitCode: 1, aborted: false });
    expect(made).toHaveLength(1);
    expect(mockCreateWorktree).not.toHaveBeenCalled();
    expect(err.join('')).toContain('Spec creation failed: Spec creation finished but spec.md was not written');
    expect(existsSync(path.join(dir(), 'requirements.json'))).toBe(true);
  });

  it('reports an aborted spec creation as an aborted run', async () => {
    makePendingSpec({ task_description: 'Run the nightly checks' });
    const controller = new AbortController();
    const { made, createBridge } = bridges({ abort: controller });
    const result = await runHeadlessTaskDetailed({
      projectPath: projectDir,
      spec: '001-demo',
      workerPath: '/fake/worker.js',
      createBridge,
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      signal: controller.signal,
      handleProcessSignals: false,
    });
    expect(result).toMatchObject({ exitCode: 1, aborted: true });
    expect(made).toHaveLength(1);
    expect(made[0].terminate).toHaveBeenCalledOnce();
    expect(mockCreateWorktree).not.toHaveBeenCalled();
  });
});

describe('runHeadlessTask token budget', () => {
  const defaultConfig = { project: { defaultTokenBudget: 1000 } };

  function expectBudget(limit: number | undefined, source: string) {
    expect(bridge.spawn).toHaveBeenCalledOnce();
    expect(bridge.spawn.mock.calls[0][0].session.tokenBudget).toBe(limit);
    const budget = { limit: limit ?? null, source };
    const records = out.map((line) => JSON.parse(line));
    expect(records).toContainEqual({ type: 'token-budget', ...budget });
    const result = records.at(-1);
    expect(result).toMatchObject({ type: 'result', tokenBudget: budget });
    return result;
  }

  it.each([
    { name: 'uses the configured default without task metadata', config: defaultConfig, limit: 1000, source: 'config' },
    { name: 'prefers the task limit over the default', config: defaultConfig, taskLimit: 500, limit: 500, source: 'task' },
    { name: 'honors an explicit unlimited task', config: defaultConfig, taskLimit: 0, source: 'task' },
    { name: 'stays unlimited without a configured default', source: 'none' },
  ])('$name', async ({ config, taskLimit, limit, source }) => {
    const specDir = makeSpec();
    if (taskLimit !== undefined) {
      writeFileSync(path.join(specDir, 'task_metadata.json'), JSON.stringify({ tokenBudget: taskLimit }));
    }
    script([{ type: 'QA_PASSED' }]);
    expect(await run({ config, json: true, sendWebhook: false })).toBe(0);
    expectBudget(limit, source);
  });

  it('rejects an invalid configured default before auth, worktree creation or bridge startup', async () => {
    makeSpec();
    const configPath = path.join(projectDir, 'headless-config.json');
    writeFileSync(configPath, JSON.stringify({ project: { defaultTokenBudget: 'lots' } }));
    const createBridge = vi.fn(() => bridge);

    expect(await run({ configPath, createBridge })).toBe(1);
    expect(err.join('')).toContain('project.defaultTokenBudget must be a positive integer');
    expect(mockResolveAuth).not.toHaveBeenCalled();
    expect(mockCreateWorktree).not.toHaveBeenCalled();
    expect(createBridge).not.toHaveBeenCalled();
    expect(bridge.spawn).not.toHaveBeenCalled();
  });

  it('reapplies the default on resume until the task limit is raised', async () => {
    const specDir = makeSpec();
    const options = { config: defaultConfig, json: true, sendWebhook: false };
    const capped = [{ type: 'TOKEN_BUDGET_REACHED', used: 1200, limit: 1000 }];

    script(capped);
    expect(await run(options)).toBe(1);
    expect(expectBudget(1000, 'config')).toMatchObject({
      reason: 'token budget reached: 1200 of 1000 tokens used',
    });

    bridge = new FakeBridge();
    out = [];
    script(capped);
    expect(await run(options)).toBe(1);
    expectBudget(1000, 'config');

    writeFileSync(path.join(specDir, 'task_metadata.json'), JSON.stringify({ tokenBudget: 5000 }));
    bridge = new FakeBridge();
    out = [];
    script([{ type: 'QA_PASSED' }]);
    expect(await run(options)).toBe(0);
    expectBudget(5000, 'task');
  });
});

describe('runHeadlessTask outcome webhook', () => {
  const HOOK = 'https://hooks.example.com/services/T000/B000/SECRETTOKEN';
  const PR = 'https://github.com/o/r/pull/7';
  let fetchMock: ReturnType<typeof vi.fn>;

  function configWith(webhook: Record<string, unknown> | undefined): string {
    const file = path.join(projectDir, 'headless-config.json');
    writeFileSync(file, JSON.stringify(webhook ? { webhook } : {}));
    return file;
  }

  const runHook = (overrides: Partial<Parameters<typeof runHeadlessTask>[0]> = {}) =>
    run({
      webhookDelay: async () => undefined,
      ...overrides,
      configPath: overrides.configPath ?? configWith({ url: HOOK }),
    });

  const bodies = (): Array<{ text: string; blocks: unknown[] }> =>
    fetchMock.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body));
  /** The link of every "View PR" button in a posted body (exact values, not substring matches). */
  const prLinks = (body: { blocks: unknown[] }): string[] =>
    (body.blocks as Array<{ type?: string; elements?: Array<{ url?: string }> }>)
      .filter((block) => block.type === 'actions')
      .flatMap((block) => (block.elements ?? []).map((element) => element.url ?? ''));

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({ status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('APERANT_WEBHOOK_URL', '');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('posts review_ready on success', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED' }]);
    expect(await runHook()).toBe(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe(HOOK);
    const [body] = bodies();
    expect(body.text).toContain('Demo');
    expect(body.text).toContain(path.basename(projectDir));
    expect(JSON.stringify(body.blocks)).toContain('Demo');
  });

  it('prints the settled receipt before the final result after a successful retry', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED' }]);
    fetchMock.mockResolvedValueOnce({ status: 429 }).mockImplementationOnce(async () => {
      expect(await readDeliveryReceipts(projectDir, '001-demo')).toMatchObject([
        { event: 'review_ready', status: 'unknown', reason: 'unconfirmed' },
      ]);
      return { status: 200 };
    });
    expect(await runHook({ json: true })).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const records = out.join('').trim().split('\n').map((line) => JSON.parse(line));
    expect(records.slice(-2)).toMatchObject([
      { type: 'delivery-receipts', spec: '001-demo', receipts: [{ status: 'delivered', attempts: 2, httpStatus: 200 }] },
      { type: 'result', kind: 'success', exitCode: 0 },
    ]);
    expect(records.at(-2).receipts).toEqual(await readDeliveryReceipts(projectDir, '001-demo'));
    expect(JSON.stringify(records.at(-2))).not.toContain('SECRETTOKEN');
  });

  it('posts blocked and keeps exit code 2 on QA_MAX_ITERATIONS', async () => {
    makeSpec();
    script([{ type: 'QA_MAX_ITERATIONS' }]);
    expect(await runHook()).toBe(2);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(bodies()[0].text.toLowerCase()).toContain('blocked');
  });

  it('posts failed and keeps exit code 1 on an error run', async () => {
    makeSpec();
    script([{ type: 'PLANNING_FAILED', error: 'no plan' }]);
    expect(await runHook()).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(bodies()[0].text.toLowerCase()).toContain('fail');
  });

  it('posts failed for a setup failure after the config loaded', async () => {
    makeSpec();
    mockResolveAuth.mockRejectedValue(new Error('No credentials found.'));
    expect(await runHook({ json: true })).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(bodies()[0].text.toLowerCase()).toContain('fail');
    expect(out.map((line) => JSON.parse(line)).slice(-2)).toMatchObject([
      { type: 'delivery-receipts', spec: '001-demo', receipts: [{ event: 'failed', status: 'delivered' }] },
      { type: 'result', kind: 'error', exitCode: 1 },
    ]);
  });

  it('sends nothing when the config itself cannot be loaded', async () => {
    makeSpec();
    expect(await runHook({ configPath: path.join(projectDir, 'missing.json') })).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts pr_opened with the https link when events.prOpened is true', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED', prUrl: PR }]);
    const config = configWith({ url: HOOK, events: { prOpened: true } });
    expect(await runHook({ configPath: config })).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [reviewReady, prOpened] = bodies();
    expect(prLinks(reviewReady)).toEqual([]);
    expect(prLinks(prOpened)).toEqual([PR]);
    expect(prOpened.text.split(' ').at(-1)).toBe(PR);
  });

  it('posts a Paused message, not Failed, for an account pause', async () => {
    makeSpec();
    script([{ type: 'PHASE_ACCOUNT_UNAVAILABLE', error: 'no account for openai' }]);
    expect(await runHook()).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [paused] = bodies();
    expect(paused.text).toMatch(/paused/i);
    expect(paused.text).not.toMatch(/fail/i);
  });

  it('sends no pr_opened when events.prOpened is false', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED', prUrl: PR }]);
    const config = configWith({ url: HOOK, events: { prOpened: false } });
    expect(await runHook({ configPath: config })).toBe(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [reviewReady] = bodies();
    expect(prLinks(reviewReady)).toEqual([]);
    expect(reviewReady.text.split(' ').at(-1)).not.toBe(PR);
    expect(out.join('')).toContain('webhook pr_opened skipped reason=event_disabled');
  });

  it('keeps exit 0 and warns without the URL when the server returns 500', async () => {
    makeSpec();
    fetchMock.mockResolvedValue({ status: 500 });
    script([{ type: 'QA_PASSED' }]);
    expect(await runHook()).toBe(0);
    const text = err.join('');
    expect(text).toContain('warning:');
    expect(text).not.toContain('hooks.example.com');
    expect(text).not.toContain('SECRETTOKEN');
  });

  it('keeps exit 0 and warns without the URL when fetch throws', async () => {
    makeSpec();
    fetchMock.mockRejectedValue(new Error(`connect failed ${HOOK}`));
    script([{ type: 'QA_PASSED' }]);
    expect(await runHook()).toBe(0);
    const text = err.join('');
    expect(text).toContain('warning:');
    expect(text).not.toContain('SECRETTOKEN');
  });

  it('reads the URL from APERANT_WEBHOOK_URL', async () => {
    makeSpec();
    vi.stubEnv('APERANT_WEBHOOK_URL', 'https://env.example.com/hook');
    script([{ type: 'QA_PASSED' }]);
    expect(await runHook({ configPath: configWith(undefined) })).toBe(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe('https://env.example.com/hook');
  });

  it('warns and sends nothing for an invalid http:// remote URL', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED' }]);
    const config = configWith({ url: 'http://remote.example.com/hook' });
    expect(await runHook({ configPath: config })).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    const text = err.join('');
    expect(text).toContain('warning: webhook disabled');
    expect(text).not.toContain('remote.example.com');
    expect(out.join('')).toContain('webhook review_ready skipped reason=invalid_target');
    expect(out.join('')).not.toContain('remote.example.com');
  });

  it('redacts the webhook secret from stderr warnings', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED' }]);
    fetchMock.mockResolvedValue({ status: 500 });
    // The secret is chosen to appear in the delivery-failure warning text.
    const config = configWith({ url: HOOK, secret: 'review_ready' });
    await runHook({ configPath: config });
    const text = err.join('');
    expect(text).toContain('webhook delivery failed for event [REDACTED]');
    expect(text).not.toContain('review_ready');
  });

  it('never calls fetch when no webhook is configured', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED' }]);
    expect(await run()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(out.join('')).not.toContain('DELIVERY');
    expect(await readDeliveryReceipts(projectDir, '001-demo')).toEqual([]);
  });
});

describe('runHeadlessTask source write-back', () => {
  const ON = { writeback: { github: true } };
  const LINEAR_TRANSITION = {
    writeback: { linear: { enabled: true, transitionOnReview: true, transitionStateName: 'In Review' } },
  };
  type ReportOutcome = NonNullable<Parameters<typeof runHeadlessTask>[0]['reportOutcome']>;
  let reportOutcome: ReturnType<typeof vi.fn<ReportOutcome>>;

  beforeEach(() => {
    reportOutcome = vi.fn<ReportOutcome>().mockResolvedValue(undefined);
    vi.stubEnv('APERANT_WEBHOOK_URL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const runWb = (overrides: Partial<Parameters<typeof runHeadlessTask>[0]> = {}) =>
    run({ config: ON, reportOutcome, ...overrides });

  it.each([
    ['success', [{ type: 'QA_PASSED', prUrl: 'https://github.com/o/r/pull/1' }], 0, 'review_ready'],
    ['qa_failed', [{ type: 'QA_MAX_ITERATIONS' }], 2, 'blocked'],
    ['error', [{ type: 'PLANNING_FAILED', error: 'no plan' }], 1, 'failed'],
  ])('reports %s with the right event', async (_name, events, code, event) => {
    makeSpec();
    script(events as Array<Record<string, unknown>>);
    expect(await runWb()).toBe(code);
    expect(reportOutcome).toHaveBeenCalledOnce();
    const input = reportOutcome.mock.calls[0][0];
    expect(input.event).toBe(event);
    expect(input.title).toBe('Demo');
    expect(input.specDirs).toEqual([
      path.join(projectDir, '.auto-claude/specs/001-demo'),
      path.join(projectDir, '.auto-claude/worktrees/tasks/001-demo/.auto-claude/specs/001-demo'),
    ]);
    expect(input.project.path).toBe(projectDir);
    if (_name === 'success') expect(input.prUrl).toBe('https://github.com/o/r/pull/1');
  });

  // zeenha fork: keep the opt-in Linear settings separate from the run outcome's event.
  it.each([
    { outcome: 'success', taskEvent: { type: 'QA_PASSED' }, code: 0, event: 'review_ready' },
    { outcome: 'qa_failed', taskEvent: { type: 'QA_MAX_ITERATIONS' }, code: 2, event: 'blocked' },
    { outcome: 'error', taskEvent: { type: 'PLANNING_FAILED', error: 'no plan' }, code: 1, event: 'failed' },
  ])('reports Linear write-back for $outcome as $event', async ({ taskEvent, code, event }) => {
    makeSpec();
    script([taskEvent]);
    expect(await runWb({ config: LINEAR_TRANSITION })).toBe(code);
    expect(reportOutcome).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      event,
      settings: expect.objectContaining({
        issue: expect.objectContaining({
          linear: true,
          linearTransitionOnReview: true,
          linearTransitionStateName: 'In Review',
        }),
      }),
    }));
  });

  it.each([
    { provider: 'GitHub', config: ON },
    { provider: 'Linear with a review transition', config: LINEAR_TRANSITION },
  ])('does not write back an account pause to $provider (not even as failed)', async ({ config }) => {
    makeSpec();
    script([{ type: 'PHASE_ACCOUNT_UNAVAILABLE', error: 'no account for openai' }]);
    expect(await runWb({ config })).toBe(1);
    expect(reportOutcome).not.toHaveBeenCalled();
  });

  it('rejects a blank Linear transition name before auth, worktree creation or bridge startup', async () => {
    makeSpec();
    const configPath = path.join(projectDir, 'headless-config.json');
    writeFileSync(configPath, JSON.stringify({
      writeback: { linear: { ...LINEAR_TRANSITION.writeback.linear, transitionStateName: '  ' } },
    }));
    const createBridge = vi.fn(() => bridge);

    expect(await run({ configPath, createBridge, reportOutcome })).toBe(1);
    expect(err.join('')).toContain('writeback.linear.transitionStateName');
    expect(mockResolveAuth).not.toHaveBeenCalled();
    expect(mockCreateWorktree).not.toHaveBeenCalled();
    expect(createBridge).not.toHaveBeenCalled();
    expect(bridge.spawn).not.toHaveBeenCalled();
    expect(reportOutcome).not.toHaveBeenCalled();
    expect(existsSync(path.join(projectDir, '.auto-claude', 'delivery-receipts.json'))).toBe(false);
  });

  it('reports a setup failure with only the main spec dir', async () => {
    makeSpec();
    mockResolveAuth.mockRejectedValue(new Error('No credentials found.'));
    expect(await runWb()).toBe(1);
    expect(reportOutcome).toHaveBeenCalledOnce();
    expect(reportOutcome.mock.calls[0][0].event).toBe('failed');
    expect(reportOutcome.mock.calls[0][0].specDirs).toEqual([path.join(projectDir, '.auto-claude/specs/001-demo')]);
  });

  it('does not report when write-back is off', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED' }]);
    expect(await runWb({ config: {} })).toBe(0);
    expect(reportOutcome).not.toHaveBeenCalled();
  });

  it('does not report when sendWriteback is false', async () => {
    makeSpec();
    script([{ type: 'QA_PASSED' }]);
    expect(await runWb({ sendWriteback: false })).toBe(0);
    expect(reportOutcome).not.toHaveBeenCalled();
  });

  it('keeps the exit code when the dispatcher throws', async () => {
    makeSpec();
    script([{ type: 'QA_MAX_ITERATIONS' }]);
    reportOutcome.mockRejectedValue(new Error('boom'));
    expect(await runWb()).toBe(2);
    expect(reportOutcome).toHaveBeenCalledOnce();
  });
});

describe('runHeadlessTask agent memory', () => {
  type StartMemory = NonNullable<WorkerBridgeCoreOptions['startMemory']>;
  let started: ReturnType<StartMemory> | undefined;
  let bridgeOptions: WorkerBridgeCoreOptions | undefined;

  beforeEach(() => {
    started = undefined;
    bridgeOptions = undefined;
    mockOpenMemoryClient.mockReset().mockResolvedValue({ close: vi.fn() });
    mockMemoryStore.mockReset().mockResolvedValue('mem-1');
  });

  /** Like WorkerBridgeCore.spawn: ask for the memory port, then finish the run. */
  function runWithMemory(config: Parameters<typeof runHeadlessTask>[0]['config'], beforeExit?: () => Promise<void>) {
    bridge.spawn.mockImplementation((executorConfig) => {
      started = bridgeOptions?.startMemory?.(executorConfig) ?? null;
      setImmediate(async () => {
        await beforeExit?.();
        bridge.emit('task-event', '001-demo', { type: 'QA_PASSED' });
        bridge.emit('exit', '001-demo', 0, 'task-execution');
      });
    });
    return run({
      config,
      verbose: true,
      createBridge: (options) => {
        bridgeOptions = options;
        return bridge;
      },
    });
  }

  it('attaches a memory port by default and stores records under the headless project id', async () => {
    makeSpec();
    let reply: unknown;
    const code = await runWithMemory({}, async () => {
      const port = started?.port;
      if (!port) return;
      reply = await new Promise((resolve) => {
        port.once('message', resolve);
        port.postMessage({
          type: 'memory:record',
          requestId: 'r1',
          entry: { type: 'gotcha', content: 'Run the build before the tests in this repo.' },
        });
      });
    });
    expect(code).toBe(0);
    expect(bridgeOptions?.startMemory).toBeTypeOf('function');
    expect(started?.port).toBeDefined();
    expect(reply).toEqual({ type: 'memory:stored', requestId: 'r1', id: 'mem-1' });
    expect(mockOpenMemoryClient).toHaveBeenCalledWith(path.join(projectDir, '.auto-claude', 'memory.db'));
    expect(mockMemoryStore).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: `headless:${projectDir}`, source: 'agent_explicit' }),
    );
  });

  it('logs the retrieval mode and reason once across runs using the same database', async () => {
    makeSpec();
    expect(await runWithMemory({})).toBe(0);
    // Exact match keeps paths, URLs, credentials and memory text out of the diagnostic.
    expect(out.join('').split('\n').filter((line) => line.startsWith('memory:'))).toEqual([
      'memory: retrieval mode keyword (reason: ollama_unreachable)',
    ]);

    out.length = 0;
    expect(await runWithMemory({})).toBe(0);
    expect(out.join('')).not.toContain('memory: retrieval mode');
    expect(mockOpenMemoryClient).toHaveBeenCalledOnce();
  });

  it('attaches no memory port when memory.enabled is false', async () => {
    makeSpec();
    expect(await runWithMemory({ memory: { enabled: false } })).toBe(0);
    expect(bridgeOptions).toBeDefined();
    expect(bridgeOptions?.startMemory).toBeUndefined();
    expect(started).toBeNull();
    expect(mockOpenMemoryClient).not.toHaveBeenCalled();
    expect(existsSync(path.join(projectDir, '.auto-claude', 'memory.db'))).toBe(false);
    expect(out.join('').split('\n').filter((line) => line.startsWith('memory:'))).toEqual(['memory: disabled']);
  });
});


import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { execFileSync } from 'child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';

vi.mock('../../ai/worktree/worktree-manager', () => ({
  createOrGetWorktree: async (projectPath: string, specId: string) => ({
    worktreePath: path.join(projectPath, '.auto-claude/worktrees/tasks', specId),
    branch: `auto-claude/${specId}`,
  }),
}));
vi.mock('../auth', () => ({
  resolveHeadlessAuth: async () => ({ auth: { apiKey: 'sk-test' }, provider: 'anthropic', modelId: 'claude-sonnet-4-5' }),
}));
vi.mock('../../ai/prompts/prompt-loader', () => ({ tryLoadPrompt: () => 'PLANNER PROMPT' }));
// zeenha fork: spy on the daemon's cached reader, and let schedule races defer
// creation while still writing real task specs.
vi.mock(import('../task-store'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createHeadlessTaskReader: vi.fn((project) => {
      const reader = actual.createHeadlessTaskReader(project);
      return { ...reader, list: vi.fn(reader.list), snapshotById: vi.fn(reader.snapshotById) };
    }),
    createScheduledTaskSpec: vi.fn(actual.createScheduledTaskSpec),
    setTaskStatus: vi.fn(actual.setTaskStatus),
  };
});

import { readDeliveryReceipts } from '../../delivery-receipts';
import { EXIT_ERROR } from '../outcome';
import { runServe, EXIT_LOCKED } from '../serve';
import type { ServeOptions } from '../serve';
import type { HeadlessBridge } from '../run-task';
import { writeStopRequest } from '../stop-request';
import { DELIVERY_TIMING_FILE } from '../../ai/logging/delivery-timing';
import type { AgentExecutorConfig } from '../../ai/agent/types';
import { createHeadlessTaskReader, createScheduledTaskSpec, listHeadlessTasks, setTaskStatus } from '../task-store';
import { createScheduleFileStore } from '../../schedule-file-store';
import { findOccurrenceSpec } from '../../schedule-occurrence';
import { createScheduleService, type ScheduleServiceDeps } from '../../schedule-service';
import { acquireProjectQueueLock, getQueueLockPath, readLockHolder, type ProjectQueueLock } from '../../utils/project-queue-lock';
import * as queueDiagnosticsFile from '../../utils/queue-diagnostics-file';
import { getServeRunningPath } from '../../utils/serve-running-file';
import { DEFAULT_PROJECT_SETTINGS } from '../../../shared/constants/config';
import type { Project } from '../../../shared/types';
import type { RecurringSchedule } from '../../../shared/types/schedule';

class FakeBridge extends EventEmitter implements HeadlessBridge {
  taskId = '';
  spawn = vi.fn((config: AgentExecutorConfig) => {
    this.taskId = config.taskId;
  });
  terminate = vi.fn(async () => {
    setImmediate(() => this.emit('exit', this.taskId, 143, 'task-execution'));
  });
  finish(events: Array<Record<string, unknown>>, code = 0) {
    for (const e of events) this.emit('task-event', this.taskId, e);
    this.emit('exit', this.taskId, code, 'task-execution');
  }
}

const T0 = new Date(2026, 5, 10, 9, 0, 0).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let projectDir: string;
let bridges: FakeBridge[];
let out: string[];
let err: string[];
let signalHandler: ((s: string) => void) | undefined;
let webhook: ReturnType<typeof vi.fn>;
let writeback: ReturnType<typeof vi.fn>;

function specDir(id: string) {
  return path.join(projectDir, '.auto-claude', 'specs', id);
}

function makeSpec(id: string, status = 'queue', extra: Record<string, unknown> = {}, metadata?: Record<string, unknown>) {
  const dir = specDir(id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'spec.md'), `# ${id}\n`);
  writeFileSync(
    path.join(dir, 'implementation_plan.json'),
    JSON.stringify({ feature: id, status, created_at: new Date(Date.now() + bridges.length).toISOString(), phases: [], ...extra })
  );
  if (metadata) writeFileSync(path.join(dir, 'task_metadata.json'), JSON.stringify(metadata));
}

function plan(id: string): Record<string, any> {
  return JSON.parse(readFileSync(path.join(specDir(id), 'implementation_plan.json'), 'utf-8'));
}

function timingEvents(id: string) {
  return JSON.parse(readFileSync(path.join(specDir(id), DELIVERY_TIMING_FILE), 'utf-8')).events;
}

function baseConfig(limit = 2) {
  return {
    project: { maxParallelTasks: limit },
    webhook: { enabled: true, url: 'https://example.com/hook', events: { reviewReady: true, failed: true, blocked: true, prOpened: false } },
  };
}

function serve(overrides: Partial<ServeOptions> = {}, limit = 2) {
  return runServe({
    projectPath: projectDir,
    workerPath: '/fake/worker.js',
    config: baseConfig(limit),
    createBridge: () => {
      const b = new FakeBridge();
      bridges.push(b);
      return b;
    },
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    installSignalHandlers: (on) => {
      signalHandler = on;
      return () => {
        signalHandler = undefined;
      };
    },
    dispatchWebhook: webhook as never,
    dispatchWriteback: writeback as never,
    shutdownTimeoutMs: 2000,
    ...overrides,
  });
}

const spawned = () => bridges.filter((b) => b.spawn.mock.calls.length > 0);

beforeEach(() => {
  projectDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'headless-serve-')));
  execFileSync('git', ['init', '-q'], { cwd: projectDir });
  bridges = [];
  out = [];
  err = [];
  signalHandler = undefined;
  webhook = vi.fn();
  writeback = vi.fn().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.mocked(createHeadlessTaskReader).mockClear();
  vi.mocked(setTaskStatus).mockReset();
  vi.unstubAllGlobals();
  rmSync(projectDir, { recursive: true, force: true });
});

async function stop(p: Promise<number>): Promise<number> {
  signalHandler?.('SIGTERM');
  return p;
}

describe('runServe queue', () => {
  // zeenha fork: persisted reasons reflect the same pass that fills the running slot.
  it('publishes and refreshes the daemon queue diagnostics, then removes them on shutdown', async () => {
    makeSpec('001-base', 'queue', { created_at: new Date(T0).toISOString() });
    makeSpec('002-dep', 'queue', { created_at: new Date(T0 + 1).toISOString() }, { taskDependencies: ['001-base'] });
    makeSpec('003-next', 'queue', { created_at: new Date(T0 + 2).toISOString() });
    let clock = T0;
    const p = serve({ now: () => clock, lockOptions: { hostname: 'fixture-host' }, safetyIntervalMs: 20 }, 1);
    try {
      const snapshot = await vi.waitFor(() => {
        expect(signalHandler).toBeDefined();
        const saved = queueDiagnosticsFile.readQueueDiagnosticsSnapshot(projectDir);
        expect(saved).not.toBeNull();
        return saved;
      });
      const holder = readLockHolder(projectDir);
      expect(holder).toMatchObject({ kind: 'daemon', host: 'fixture-host', token: expect.any(String) });
      expect(snapshot).toMatchObject({
        projectPath: projectDir,
        evaluatedAt: T0,
        owner: { kind: 'daemon', token: holder?.token },
        maxParallelTasks: 1,
        inProgressCount: 1,
        tasks: [
          { taskId: '002-dep', primary: 'dependencies', blockers: [{ taskId: '001-base', reason: 'not_finished' }] },
          { taskId: '003-next', primary: 'parallel_limit', reasons: ['parallel_limit'] },
        ],
      });

      clock += 30_000;
      await vi.waitFor(() => {
        expect(queueDiagnosticsFile.readQueueDiagnosticsSnapshot(projectDir)?.evaluatedAt).toBe(clock);
      });
    } finally {
      expect(await stop(p)).toBe(0);
    }
    expect(existsSync(queueDiagnosticsFile.getQueueDiagnosticsPath(projectDir))).toBe(false);
  });

  it('discards an old snapshot at startup and logs publication failures only once without stopping the queue', async () => {
    makeSpec('001-base');
    const snapshotPath = queueDiagnosticsFile.getQueueDiagnosticsPath(projectDir);
    mkdirSync(path.dirname(snapshotPath), { recursive: true });
    writeFileSync(snapshotPath, '{"previousOwner":true}');
    const detail = 'private filesystem error detail';
    const writeSnapshot = vi.spyOn(queueDiagnosticsFile, 'writeQueueDiagnosticsSnapshot').mockImplementation(() => {
      throw new Error(detail);
    });
    const p = serve({ safetyIntervalMs: 20 }, 1);
    try {
      await vi.waitFor(() => {
        expect(signalHandler).toBeDefined();
        expect(writeSnapshot.mock.calls.length).toBeGreaterThan(1);
        expect(spawned().map((b) => b.taskId)).toEqual(['001-base']);
      });
      expect(existsSync(snapshotPath)).toBe(false);
      expect(out.filter((line) => line.includes('Could not publish queue diagnostics'))).toHaveLength(1);
      expect([...out, ...err].join('')).not.toContain(detail);
    } finally {
      writeSnapshot.mockRestore();
      await stop(p);
    }
  });

  it('reports the configured default and applies it only to tasks without a budget override', async () => {
    makeSpec('001-inherit');
    makeSpec('002-unlimited', 'queue', {}, { tokenBudget: 0 });
    const p = serve({ config: { project: { maxParallelTasks: 2, defaultTokenBudget: 1000 } } });
    try {
      await vi.waitFor(() => expect(spawned()).toHaveLength(2));
      const inherited = spawned().find((b) => b.taskId === '001-inherit');
      const unlimited = spawned().find((b) => b.taskId === '002-unlimited');
      expect(inherited?.spawn.mock.calls[0][0].session.tokenBudget).toBe(1000);
      expect(unlimited).toBeDefined();
      expect(unlimited?.spawn.mock.calls[0][0].session.tokenBudget).toBeUndefined();
      expect(out[0]).toContain('up to 2 parallel task(s), default token budget 1000 tokens\n');
      expect(out).toContain('[001-inherit] token budget: 1000 tokens (source: config)\n');
      expect(out).toContain('[002-unlimited] token budget: unlimited (source: task)\n');
    } finally {
      await stop(p);
    }
  });

  it('keeps queued tasks unlimited and the startup line unchanged without a default', async () => {
    makeSpec('001-a');
    const p = serve({ now: () => T0 });
    try {
      await vi.waitFor(() => expect(spawned()).toHaveLength(1));
      expect(spawned()[0].spawn.mock.calls[0][0].session.tokenBudget).toBeUndefined();
      expect(out[0]).toBe(
        `${new Date(T0).toISOString()} Serving ${path.basename(projectDir)} (${projectDir}), up to 2 parallel task(s)\n`
      );
    } finally {
      await stop(p);
    }
  });

  it('respects maxParallelTasks and starts the next task when a slot frees', async () => {
    makeSpec('001-a');
    makeSpec('002-b');
    makeSpec('003-c');
    const p = serve();
    await vi.waitFor(() => expect(spawned()).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(spawned()).toHaveLength(2);
    expect(plan('001-a').status).toBe('in_progress');
    expect(plan('003-c').status).toBe('queue');

    spawned()[0].finish([{ type: 'QA_PASSED' }]);
    await vi.waitFor(() => expect(spawned()).toHaveLength(3));
    expect(plan('001-a').status).toBe('human_review');
    expect(plan('001-a').reviewReason).toBe('completed');
    expect(await stop(p)).toBe(0);
  });

  // zeenha fork: an account pause frees the slot, but the next task must not start into the same limit
  it('cools down after an account pause instead of starting the next queued task', async () => {
    makeSpec('001-a');
    makeSpec('002-b');
    const p = serve({ safetyIntervalMs: 20 }, 1);
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    spawned()[0].finish([{ type: 'PHASE_ACCOUNT_UNAVAILABLE', error: 'no account for anthropic' }], 3);
    await vi.waitFor(() => expect(plan('001-a').reviewReason).toBe('account_required'));
    // Several safety passes run during the cooldown; none starts the next task
    await new Promise((r) => setTimeout(r, 150));
    expect(spawned()).toHaveLength(1);
    expect(plan('002-b').status).toBe('queue');
    expect(out.join('')).toContain('lack of account capacity');
    expect(await stop(p)).toBe(0);
  });

  it('starts a dependent only after its dependency is done', async () => {
    makeSpec('001-base');
    makeSpec('002-dep', 'queue', {}, { taskDependencies: ['001-base'] });
    makeSpec('003-other');
    const p = serve({}, 3);
    await vi.waitFor(() => expect(spawned()).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(spawned().map((b) => b.taskId).sort()).toEqual(['001-base', '003-other']);
    expect(plan('002-dep').status).toBe('queue');

    // The dependency becomes done (merged elsewhere); the next queue pass starts the dependent
    writeFileSync(
      path.join(specDir('001-base'), 'implementation_plan.json'),
      JSON.stringify({ feature: 'base', status: 'done', phases: [] })
    );
    spawned().find((b) => b.taskId === '003-other')?.finish([{ type: 'QA_PASSED' }]);
    await vi.waitFor(() => expect(spawned().map((b) => b.taskId)).toContain('002-dep'));
    await stop(p);
  });

  it('maps outcomes to statuses and sends one webhook per terminal outcome', async () => {
    makeSpec('001-a');
    makeSpec('002-b');
    // The runner's own webhook (cli.js run) must stay off under the daemon: one notification per outcome.
    const fetchMock = vi.fn().mockResolvedValue({ status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    const p = serve();
    await vi.waitFor(() => expect(spawned()).toHaveLength(2));
    const byTask = (id: string) => spawned().find((b) => b.taskId === id) as FakeBridge;
    byTask('001-a').finish([{ type: 'QA_MAX_ITERATIONS' }]);
    byTask('002-b').finish([{ type: 'CODING_FAILED', error: 'x' }]);
    await vi.waitFor(() => expect(webhook).toHaveBeenCalledTimes(2));
    expect(plan('001-a').status).toBe('human_review');
    expect(plan('001-a').reviewReason).toBe('qa_rejected');
    expect(plan('002-b').status).toBe('error');
    const statuses = webhook.mock.calls.map((c) => [c[1].status, c[1].reviewReason]);
    expect(statuses).toContainEqual(['human_review', 'qa_rejected']);
    expect(statuses).toContainEqual(['error', undefined]);
    expect(webhook.mock.calls[0][0]).toEqual({
      enabled: true,
      url: 'https://example.com/hook',
      events: { reviewReady: true, failed: true, blocked: true, prOpened: false },
    });
    await stop(p);
    expect(webhook).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('emits correlated NDJSON and drains delivery without occupying a build slot', async () => {
    makeSpec('001-a');
    makeSpec('002-b');
    let acknowledge!: (response: { status: number }) => void;
    const pending = new Promise<{ status: number }>((resolve) => { acknowledge = resolve; });
    const fetchMock = vi.fn(() => pending);
    vi.stubGlobal('fetch', fetchMock);
    const p = serve({ json: true, dispatchWebhook: undefined }, 1);
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    spawned()[0].finish([{ type: 'QA_PASSED' }]);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(spawned()).toHaveLength(2));
    expect(plan('001-a').status).toBe('human_review');
    expect(await readDeliveryReceipts(projectDir, '001-a')).toMatchObject([{ status: 'unknown', reason: 'unconfirmed' }]);

    const drained = vi.fn();
    void p.then(drained);
    signalHandler?.('SIGTERM');
    await vi.waitFor(() => expect(plan('002-b').status).toBe('queue'));
    expect(drained).not.toHaveBeenCalled();
    acknowledge({ status: 200 });
    expect(await p).toBe(0);
    const records = out.join('').trim().split('\n').map((line) => JSON.parse(line));
    expect(records).toEqual(expect.arrayContaining([
      // zeenha fork: verification is visible without changing the completion status.
      expect.objectContaining({
        type: 'daemon-log', taskId: '001-a',
        message: '001-a finished: human_review (completed) verification=unavailable/missing',
      }),
      expect.objectContaining({
        type: 'result', taskId: '001-a', kind: 'success', exitCode: 0,
        verification: { state: 'unavailable', reason: 'missing' },
      }),
    ]));
    expect(records.filter((record) => record.type === 'delivery-receipts')).toMatchObject([
      { taskId: '001-a', spec: '001-a', receipts: [{ operation: 'webhook', status: 'delivered' }] },
    ]);
    expect(plan('001-a')).toMatchObject({ status: 'human_review', reviewReason: 'completed' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('leaves an unknown after shutdown times out and does not send again on restart', async () => {
    makeSpec('001-a');
    const fetchMock = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetchMock);
    const p = serve({ dispatchWebhook: undefined, shutdownTimeoutMs: 0 });
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    spawned()[0].finish([{ type: 'QA_PASSED' }]);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(await stop(p)).toBe(0);
    expect(plan('001-a').status).toBe('human_review');
    expect(await readDeliveryReceipts(projectDir, '001-a')).toMatchObject([{ status: 'unknown', reason: 'unconfirmed' }]);

    const restart = serve({ dispatchWebhook: undefined });
    await vi.waitFor(() => expect(signalHandler).toBeDefined());
    expect(await stop(restart)).toBe(0);
    expect(spawned()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('exits 1 and starts nothing when the webhook url is invalid', async () => {
    makeSpec('001-a');
    const code = await serve({ config: { webhook: { enabled: true, url: 'http://example.com/hook' } } });
    expect(code).toBe(1);
    expect(err.join('')).toContain('webhook.url is not valid');
    expect(err.join('')).not.toContain('example.com');
    expect(bridges).toHaveLength(0);
    expect(existsSync(path.join(projectDir, '.auto-claude', '.locks'))).toBe(false);
  });

  it('rejects an invalid default from the config file before locking the queue or creating a bridge', async () => {
    makeSpec('001-a');
    const configPath = path.join(projectDir, 'headless-config.json');
    writeFileSync(configPath, JSON.stringify({ project: { defaultTokenBudget: 0 } }));

    await expect(serve({ config: undefined, configPath })).resolves.toBe(EXIT_ERROR);
    expect(err.join('')).toContain('project.defaultTokenBudget');
    expect(bridges).toHaveLength(0);
    expect(existsSync(path.dirname(getQueueLockPath(projectDir)))).toBe(false);
  });

  it('exits 3 and starts nothing when a desktop holds the lock', async () => {
    makeSpec('001-a');
    const held = acquireProjectQueueLock(projectDir, 'desktop');
    expect(held.ok).toBe(true);
    const code = await serve();
    expect(code).toBe(EXIT_LOCKED);
    expect(err.join('')).toContain('Cannot start: project queue is already run by desktop app');
    expect(err.join('')).toContain(`pid ${process.pid}`);
    expect(bridges).toHaveLength(0);
    expect(plan('001-a').status).toBe('queue');
    if (held.ok) held.lock.release();
  });

  it('SIGTERM terminates bridges, requeues tasks, resets stuck subtasks and removes the lock', async () => {
    makeSpec('001-a', 'queue', {
      phases: [{ name: 'p', subtasks: [{ id: 's1', status: 'completed' }, { id: 's2', status: 'in_progress' }] }],
    });
    const p = serve();
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    expect(existsSync(getQueueLockPath(projectDir))).toBe(true);
    signalHandler?.('SIGTERM');
    expect(await p).toBe(0);
    expect(spawned()[0].terminate).toHaveBeenCalled();
    const after = plan('001-a');
    expect(after.status).toBe('queue');
    expect(after.phases[0].subtasks.map((s: { status: string }) => s.status)).toEqual(['completed', 'pending']);
    expect(existsSync(getQueueLockPath(projectDir))).toBe(false);
    expect(webhook).not.toHaveBeenCalled();
  });

  it('starts an externally queued task on a safety pass after its backlog plan was cached', async () => {
    const id = '001-a';
    makeSpec(id, 'backlog');
    const planPath = path.join(specDir(id), 'implementation_plan.json');
    const mtime = new Date(Date.now() - 10_000);
    utimesSync(planPath, mtime, mtime);
    const p = serve({ safetyIntervalMs: 50 });
    await vi.waitFor(() => expect(signalHandler).toBeDefined());
    try {
      const reader = vi.mocked(createHeadlessTaskReader).mock.results[0].value;
      expect(reader.snapshotById).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(reader.stats.hits).toBeGreaterThan(0));
      expect(spawned()).toHaveLength(0);

      // Preserve size and mtime so the reader must notice the new file identity.
      const queued = JSON.stringify({ ...plan(id), status: 'queue' }).padEnd(readFileSync(planPath).length);
      const tempPath = `${planPath}.tmp`;
      writeFileSync(tempPath, queued);
      utimesSync(tempPath, mtime, mtime);
      renameSync(tempPath, planPath);

      await vi.waitFor(() => expect(spawned().map((b) => b.taskId)).toEqual([id]));
      expect(plan(id).status).toBe('in_progress');
    } finally {
      expect(await stop(p)).toBe(0);
    }
  });

  it('recovers every saved running task from one startup snapshot', async () => {
    const taskIds = ['001-a', '002-b', '003-c'];
    for (const id of taskIds) {
      makeSpec(id, 'in_progress', {
        phases: [{ name: 'p', subtasks: [{ id: 's1', status: 'in_progress' }] }],
      });
    }
    const runningPath = getServeRunningPath(projectDir);
    mkdirSync(path.dirname(runningPath), { recursive: true });
    writeFileSync(runningPath, JSON.stringify({ taskIds }));

    const p = serve({}, 0);
    await vi.waitFor(() => expect(signalHandler).toBeDefined());
    try {
      expect(createHeadlessTaskReader).toHaveBeenCalledTimes(1);
      const reader = vi.mocked(createHeadlessTaskReader).mock.results[0].value;
      expect(reader.snapshotById).toHaveBeenCalledTimes(1);
      // zeenha fork: the startup pass reads tasks for promotion, state emission and diagnostics, not recovery.
      expect(reader.list).toHaveBeenCalledTimes(3);
      for (const id of taskIds) {
        expect(plan(id).status).toBe('queue');
        expect(plan(id).phases[0].subtasks[0].status).toBe('pending');
        expect(timingEvents(id)).toMatchObject([
          { status: 'queue', from: 'in_progress', interrupted: true, source: 'daemon' },
        ]);
      }
      expect(existsSync(runningPath)).toBe(false);
    } finally {
      expect(await stop(p)).toBe(0);
    }
  });
});

function writeSchedule(over: Partial<RecurringSchedule> = {}) {
  const file = path.join(projectDir, '.auto-claude', 'schedules.json');
  const schedule: RecurringSchedule = {
    id: 's1',
    projectId: 'whatever',
    name: 'nightly',
    enabled: true,
    cadence: { kind: 'daily', time: '09:00' },
    template: { title: 'Nightly check', description: 'do it', tokenBudget: 1000 },
    createdAt: 0,
    updatedAt: 0,
    nextRunAt: T0,
    history: [],
    ...over,
  };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, schedules: [schedule] }));
  return file;
}
const readSchedule = (file: string): RecurringSchedule => JSON.parse(readFileSync(file, 'utf-8')).schedules[0];

describe('runServe schedules', () => {
  let daemon: Promise<number> | undefined;

  afterEach(async () => {
    try {
      if (daemon) await stop(daemon);
    } finally {
      daemon = undefined;
      vi.mocked(createScheduledTaskSpec).mockReset();
    }
  });

  function serveSchedules(options: Partial<ServeOptions> = {}, limit = 2) {
    daemon = serve({ now: () => T0, tickIntervalMs: 20, ...options }, limit);
    return daemon;
  }

  function makeSchedule(over: Partial<RecurringSchedule> = {}): RecurringSchedule {
    return {
      id: 's1',
      projectId: 'desktop-project',
      name: 'nightly',
      enabled: true,
      cadence: { kind: 'daily', time: '09:00' },
      template: { title: 'Nightly check', description: 'do it', tokenBudget: 1000 },
      createdAt: 0,
      updatedAt: 0,
      nextRunAt: T0,
      history: [],
      ...over,
    };
  }

  async function seedSchedules(schedules: RecurringSchedule[], filename = 'schedules.json') {
    const file = path.join(projectDir, '.auto-claude', filename);
    const store = createScheduleFileStore(file);
    for (const schedule of schedules) await store.insertSchedule(schedule);
    return { file, store };
  }

  function waitForHistory(
    store: ReturnType<typeof createScheduleFileStore>,
    id: string,
    kinds: RecurringSchedule['history'][number]['kind'][]
  ) {
    return vi.waitFor(() => {
      const schedule = store.getSchedule(id);
      if (!schedule) throw new Error(`Schedule ${id} not found`);
      expect(schedule.history.map((h) => h.kind)).toEqual(kinds);
      return schedule;
    });
  }

  it('fires a due schedule and starts its task with the schedule budget rather than the default', async () => {
    const due = makeSchedule({ template: { title: 'Nightly check', description: 'do it', tokenBudget: 5000 } });
    const { store } = await seedSchedules([due]);
    const p = serveSchedules({ config: { project: { defaultTokenBudget: 1000 } } });
    try {
      const schedule = await waitForHistory(store, due.id, ['started']);
      await vi.waitFor(() => expect(spawned()).toHaveLength(1));
      expect(createScheduledTaskSpec).toHaveBeenCalledWith(
        expect.objectContaining({ id: `headless:${projectDir}` }),
        due.template,
        due.id,
        T0,
        vi.mocked(createHeadlessTaskReader).mock.results[0]?.value.cache,
        expect.objectContaining({ trigger: 'auto' })
      );
      expect(schedule.projectId).toBe(due.projectId);
      expect(schedule.nextRunAt).toBe(T0 + DAY);
      const taskId = schedule.lastTaskId as string;
      expect(plan(taskId).status).toBe('in_progress');
      // zeenha fork: no spec.md yet, so spec creation runs first, from the template description.
      const specRun = spawned()[0];
      expect(specRun.taskId).toBe(taskId);
      expect(specRun.spawn.mock.calls[0][0].processType).toBe('spec-creation');
      expect(specRun.spawn.mock.calls[0][0].session.initialMessages[0].content).toContain('Task: do it');
      expect(existsSync(path.join(specDir(taskId), 'spec.md'))).toBe(false);
      writeFileSync(path.join(specDir(taskId), 'spec.md'), '# Nightly check\n');
      specRun.finish([]);

      await vi.waitFor(() => expect(spawned()).toHaveLength(2));
      const build = spawned()[1];
      expect(build.taskId).toBe(taskId);
      expect(build.spawn.mock.calls[0][0].processType).toBe('task-execution');
      expect(build.spawn.mock.calls[0][0].session.tokenBudget).toBe(5000);
      expect(out).toContain(`[${taskId}] token budget: 5000 tokens (source: schedule)\n`);
    } finally {
      await stop(p);
    }
    expect(plan(spawned()[0].taskId).status).toBe('queue');
  });

  it('records the queue transition once when creating a scheduled task', async () => {
    const due = makeSchedule();
    const { store } = await seedSchedules([due]);
    serveSchedules({}, 0);

    const schedule = await waitForHistory(store, due.id, ['started']);
    const taskId = schedule.lastTaskId as string;
    expect(setTaskStatus).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ path: projectDir }), taskId, 'queue', undefined,
      vi.mocked(createHeadlessTaskReader).mock.results[0]?.value.cache
    );
    expect(timingEvents(taskId)).toMatchObject([{ status: 'queue', source: 'daemon' }]);
  });

  it('does not reset a finished occurrence reused by the under-lock lookup', async () => {
    const due = makeSchedule();
    const { store } = await seedSchedules([due]);
    const real = await vi.importActual<typeof import('../task-store')>('../task-store');
    vi.mocked(createScheduledTaskSpec).mockImplementationOnce(async (...args) => {
      // A spec appears after the service lookup but before creation takes the lock.
      const { task } = await real.createScheduledTaskSpec(...args);
      writeFileSync(path.join(specDir(task.id), 'implementation_plan.json'), JSON.stringify({ ...plan(task.id), status: 'done' }));
      return real.createScheduledTaskSpec(...args);
    });
    serveSchedules({}, 0);

    const schedule = await waitForHistory(store, due.id, ['started']);
    const taskId = schedule.lastTaskId as string;
    expect(await vi.mocked(createScheduledTaskSpec).mock.results[0]?.value).toMatchObject({
      task: { id: taskId }, outcome: 'reused',
    });
    expect(setTaskStatus).not.toHaveBeenCalled();
    expect(plan(taskId).status).toBe('done');
    expect(readdirSync(specDir(''))).toEqual([taskId]);
  });

  it('still records a started dispatch if recording the queue status fails after commit', async () => {
    const due = makeSchedule();
    const { store } = await seedSchedules([due]);
    vi.mocked(setTaskStatus).mockRejectedValueOnce(new Error('queue timing failed'));
    serveSchedules({}, 0);

    const schedule = await waitForHistory(store, due.id, ['started']);
    const taskId = schedule.lastTaskId as string;
    expect(plan(taskId).status).toBe('queue');
    expect(out.join('')).toContain(`Could not record queue status for ${taskId}: queue timing failed`);
  });

  it('adopts a committed occurrence on restart before applying the missed-run skip policy', async () => {
    const due = makeSchedule({ missedRunPolicy: 'skip' });
    const { store } = await seedSchedules([due]);
    const real = await vi.importActual<typeof import('../task-store')>('../task-store');
    const { task } = await real.createScheduledTaskSpec({ id: due.projectId, path: projectDir }, due.template, due.id, T0);
    serveSchedules({ now: () => T0 + DAY + HOUR }, 0);

    const schedule = await waitForHistory(store, due.id, ['started']);
    expect(schedule).toMatchObject({
      lastTaskId: task.id,
      nextRunAt: T0 + 2 * DAY,
      history: [{ kind: 'started', detail: 'recovered', taskId: task.id }],
    });
    expect(createScheduledTaskSpec).not.toHaveBeenCalled();
    expect(setTaskStatus).not.toHaveBeenCalled();
    expect(readdirSync(specDir(''))).toEqual([task.id]);
  });

  it('fails a scheduled task whose spec creation does not write spec.md, without starting a build', async () => {
    const { store } = await seedSchedules([makeSchedule()]);
    serveSchedules();
    const schedule = await waitForHistory(store, 's1', ['started']);
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    const taskId = schedule.lastTaskId as string;
    spawned()[0].finish([]);

    await vi.waitFor(() => expect(plan(taskId).status).toBe('error'));
    expect(spawned()).toHaveLength(1);
    expect(err.join('')).toContain('Spec creation failed: Spec creation finished but spec.md was not written');
    // The task's folder is kept; only a spec this run allocated is ever removed.
    expect(existsSync(path.join(specDir(taskId), 'requirements.json'))).toBe(true);
  });

  it('filters out other projects when a project ID is configured', async () => {
    const selected = makeSchedule({ projectId: 'selected-project' });
    const excluded = makeSchedule({ id: 'other', projectId: 'other-project' });
    // Put the other due row first so a daemon that ignores the filter cannot skip it by timing.
    const { file, store } = await seedSchedules([excluded, selected], 'shared-schedules.json');
    serveSchedules({ schedulesPath: file, projectId: selected.projectId });

    const schedule = await waitForHistory(store, selected.id, ['started']);
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    expect(schedule.projectId).toBe(selected.projectId);
    expect(spawned()[0].taskId).toBe(schedule.lastTaskId);
    expect(createScheduledTaskSpec).toHaveBeenCalledTimes(1);
    expect(store.getSchedule(excluded.id)).toEqual(excluded);
  });

  it('preserves disk project identity and a concurrent acknowledgement in a shared store', async () => {
    const pendingReport = { id: 'report', kind: 'failed', at: T0 - DAY, acknowledged: false } as const;
    const due = makeSchedule({ history: [pendingReport] });
    const unrelated = makeSchedule({ id: 'other', projectId: 'other-project', nextRunAt: T0 + DAY });
    const { file, store } = await seedSchedules([due, unrelated], 'shared-schedules.json');
    const real = await vi.importActual<typeof import('../task-store')>('../task-store');
    let entered = false;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(createScheduledTaskSpec).mockImplementationOnce(async (...args) => {
      entered = true;
      await released;
      return real.createScheduledTaskSpec(...args);
    });

    serveSchedules({ schedulesPath: file });
    let acknowledged: RecurringSchedule | undefined;
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      acknowledged = await store.updateSchedule(due.id, (current) => ({
        history: current.history.map((report) => ({ ...report, acknowledged: true })),
      }));
    } finally {
      release();
    }

    const schedule = await waitForHistory(store, due.id, ['failed', 'started']);
    expect(acknowledged?.history).toEqual([{ ...pendingReport, acknowledged: true }]);
    expect(schedule.projectId).toBe(due.projectId);
    expect(schedule.nextRunAt).toBe(T0 + DAY);
    expect(schedule.lastRunAt).toBe(T0);
    expect(schedule.lastTaskId).toEqual(expect.any(String));
    expect(schedule.history).toEqual([
      { ...pendingReport, acknowledged: true },
      expect.objectContaining({ kind: 'started', taskId: schedule.lastTaskId, acknowledged: false }),
    ]);
    expect(store.getSchedule(unrelated.id)).toEqual(unrelated);
    await vi.waitFor(() => expect(spawned().map((bridge) => bridge.taskId)).toEqual([schedule.lastTaskId]));
  });

  it('records a missed run and creates one catch-up task', async () => {
    const { store } = await seedSchedules([makeSchedule()]);
    serveSchedules({ now: () => T0 + 3 * DAY + 1000 }, 5);
    const schedule = await waitForHistory(store, 's1', ['missed', 'started']);
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    expect(schedule.history[0].missedCount).toBe(4);
    expect(createScheduledTaskSpec).toHaveBeenCalledTimes(1);
    expect(out.join('')).toContain('daily at 09:00, missed runs: catch up');
    await vi.waitFor(() => expect(out.filter((line) => line.includes('created one catch-up task'))).toHaveLength(1));
  });

  it('skips a missed window without creating a task and logs the next run', async () => {
    const { store } = await seedSchedules([makeSchedule({ missedRunPolicy: 'skip' })]);
    serveSchedules({ now: () => T0 + 3 * DAY + 1000 }, 5);
    const schedule = await waitForHistory(store, 's1', ['skipped_missed']);
    expect(schedule.history[0].missedCount).toBe(4);
    await new Promise((r) => setTimeout(r, 100));
    expect(spawned()).toHaveLength(0);
    expect(createScheduledTaskSpec).not.toHaveBeenCalled();
    const specsDir = path.join(projectDir, '.auto-claude', 'specs');
    expect(existsSync(specsDir) ? readdirSync(specsDir) : []).toEqual([]);
    expect(store.getSchedule('s1')?.nextRunAt).toBe(T0 + 4 * DAY);
    expect(out.join('')).toContain(`Schedule "nightly": daily at 09:00, missed runs: skip, next run ${new Date(T0).toISOString()}`);
    await vi.waitFor(() =>
      expect(out.join('')).toContain(`missed 4 runs, skipped (missed runs: skip); next run ${new Date(T0 + 4 * DAY).toISOString()}`)
    );
  });

  it('runs a skip schedule on time without logging previously saved history', async () => {
    const { store } = await seedSchedules([
      makeSchedule({
        missedRunPolicy: 'skip',
        history: [{ id: 'old-skip', at: T0 - DAY, kind: 'skipped_missed', missedCount: 1, acknowledged: false }],
      }),
    ]);
    serveSchedules();
    const schedule = await waitForHistory(store, 's1', ['skipped_missed', 'started']);
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    expect(schedule.nextRunAt).toBe(T0 + DAY);
    const taskId = spawned()[0].taskId;
    expect(schedule.lastTaskId).toBe(taskId);
    expect(plan(taskId).status).toBe('in_progress');
    await vi.waitFor(() => expect(out.join('')).toContain(`Schedule "nightly": created task ${taskId}`));
    expect(out.join('')).not.toContain('missed 1 run, skipped');
  });

  it('stops an over-budget scheduled task; status error and a failed webhook', async () => {
    const { store } = await seedSchedules([
      makeSchedule({ template: { title: 'Nightly check', description: 'do it', tokenBudget: 100 } }),
    ]);
    const p = serveSchedules();
    await vi.waitFor(() => expect(signalHandler).toBeDefined());
    try {
      const schedule = await waitForHistory(store, 's1', ['started']);
      await vi.waitFor(() => expect(spawned()).toHaveLength(1));
      const taskId = schedule.lastTaskId as string;
      writeFileSync(
        path.join(specDir(taskId), 'run_metrics.json'),
        JSON.stringify({ sessions: [{ tokens: { input: 80, output: 60 } }] })
      );
      await vi.waitFor(() => expect(webhook).toHaveBeenCalledTimes(1), { timeout: 3000 });
      expect(spawned()[0].terminate).toHaveBeenCalled();
      expect(plan(taskId).status).toBe('error');
      expect(webhook.mock.calls[0][1].status).toBe('error');
      expect(timingEvents(taskId).at(-1)).toMatchObject({
        status: 'error', from: 'in_progress', pause: 'budget', source: 'daemon',
      });
      await waitForHistory(store, 's1', ['started', 'budget_exceeded']);
    } finally {
      await stop(p);
    }
    expect(webhook).toHaveBeenCalledTimes(1);
  });

  it('stops an over-budget task without writing to a schedule excluded by the project filter', async () => {
    const selected = makeSchedule({ projectId: 'selected-project', enabled: false, nextRunAt: null });
    const excluded = makeSchedule({ id: 'other', projectId: 'other-project', enabled: false, nextRunAt: null });
    const { file, store } = await seedSchedules([selected, excluded], 'shared-schedules.json');
    const taskId = '001-existing';
    makeSpec(taskId, 'queue', {}, { sourceType: 'schedule', scheduleId: excluded.id, tokenBudget: 100 });
    writeFileSync(
      path.join(specDir(taskId), 'run_metrics.json'),
      JSON.stringify({ sessions: [{ tokens: { input: 80, output: 60 } }] })
    );

    serveSchedules({ schedulesPath: file, projectId: selected.projectId });

    await vi.waitFor(
      () => {
        expect(plan(taskId).status).toBe('error');
        // Budget enforcement notifies after deciding whether to persist a report.
        expect(out.join('')).toContain(`Schedules changed for ${selected.projectId}`);
      },
      { timeout: 3000 }
    );
    expect(spawned()).toHaveLength(1);
    expect(spawned()[0].taskId).toBe(taskId);
    expect(spawned()[0].terminate).toHaveBeenCalledTimes(1);
    expect(store.getSchedule(excluded.id)).toEqual(excluded);
    expect(store.getSchedule(selected.id)).toEqual(selected);
  });
});

// zeenha fork: schedule history and the next due time must survive a queue-lock handoff.
describe('schedule handoff between desktop and daemon', () => {
  const projectId = 'desktop-project';
  const schedulesPath = () => path.join(projectDir, '.auto-claude', 'schedules.json');
  const serveSchedules = (now: () => number) => serve({
    schedulesPath: schedulesPath(),
    projectId,
    now,
    tickIntervalMs: 20,
    // Queue-lock heartbeats use wall time on both sides, not the simulated schedule clock.
    lockOptions: { now: Date.now },
  });

  function desktopSide(nowRef: { now: number }) {
    const store = createScheduleFileStore(schedulesPath());
    const project: Project = {
      id: projectId,
      path: projectDir,
      name: 'desktop project',
      autoBuildPath: '.auto-claude',
      settings: { ...DEFAULT_PROJECT_SETTINGS, maxParallelTasks: 0 },
      createdAt: new Date(T0),
      updatedAt: new Date(T0),
    };
    let lock: ProjectQueueLock | undefined;
    const canRun = vi.fn(() => {
      if (lock) return true;
      const acquired = acquireProjectQueueLock(projectDir, 'desktop');
      if (!acquired.ok) return false;
      lock = acquired.lock;
      lock.startHeartbeat();
      return true;
    });
    const createTask = vi.fn<ScheduleServiceDeps['createTask']>(async (_id, template, scheduleId, scheduledFor, trigger) => {
      const { task } = await createScheduledTaskSpec(project, template, scheduleId, scheduledFor, undefined, { trigger });
      return task.id;
    });
    const service = createScheduleService({
      now: () => nowRef.now,
      listSchedules: store.listSchedules,
      updateSchedule: async (id, mutator) => (await store.updateSchedule(id, mutator)) !== undefined,
      getProject: (id) => (id === projectId ? project : undefined),
      listTasks: () => listHeadlessTasks(project),
      findOccurrenceTask: (_id, scheduleId, scheduledFor) => {
        const found = findOccurrenceSpec(project, { scheduleId, scheduledFor });
        return found ? { taskId: found.specId, state: found.state } : undefined;
      },
      createTask,
      startTask: vi.fn().mockResolvedValue(undefined),
      isRunning: () => false,
      stopTask: vi.fn(),
      readTaskTokens: () => 0,
      notifyChanged: vi.fn(),
      canRun,
    });
    return {
      tick: service.tick,
      canRun,
      createTask,
      release() {
        lock?.release();
        lock = undefined;
      },
    };
  }

  function scheduledTaskIds() {
    const specs = specDir('');
    if (!existsSync(specs)) return [];
    return readdirSync(specs, { withFileTypes: true })
      .filter((entry) => {
        if (!entry.isDirectory()) return false;
        const metaPath = path.join(specDir(entry.name), 'task_metadata.json');
        return existsSync(metaPath) && JSON.parse(readFileSync(metaPath, 'utf-8')).scheduleId === 's1';
      })
      .map((entry) => entry.name)
      .sort();
  }

  it.each([
    { policy: 'default', skip: false },
    { policy: 'skip', skip: true },
  ])('dispatches each run only once across a desktop → daemon → desktop handoff ($policy policy)', async ({ skip }) => {
    const file = writeSchedule({ projectId, ...(skip ? { missedRunPolicy: 'skip' } : {}) });
    const desktop = desktopSide({ now: T0 });
    try {
      await desktop.tick();
      expect(readLockHolder(projectDir)?.kind).toBe('desktop');
      expect(desktop.createTask).toHaveBeenCalledTimes(1);
      const initialTaskIds = scheduledTaskIds();
      expect(initialTaskIds).toHaveLength(1);
      const [taskId] = initialTaskIds;
      expect(readSchedule(file)).toMatchObject({
        lastTaskId: taskId,
        nextRunAt: T0 + DAY,
        history: [{ kind: 'started', taskId }],
      });
      expect(plan(taskId).status).toBe('queue');
      // Finish the original task so the unfinished-task rule does not take precedence.
      writeFileSync(
        path.join(specDir(taskId), 'implementation_plan.json'),
        JSON.stringify({ ...plan(taskId), status: 'done' })
      );
    } finally {
      desktop.release();
    }

    const daemon = serveSchedules(() => T0 + 3 * DAY + HOUR);
    const missedWindow = { missedCount: 3, missedFrom: T0 + DAY, missedTo: T0 + 3 * DAY };
    try {
      await vi.waitFor(() => {
        expect(readSchedule(file)).toMatchObject({
          projectId,
          nextRunAt: T0 + 4 * DAY,
          history: [
            { kind: 'started' },
            ...(skip ? [{ kind: 'skipped_missed', ...missedWindow }] : [{ kind: 'missed', ...missedWindow }, { kind: 'started' }]),
          ],
        });
        if (!skip) expect(spawned().map((bridge) => bridge.taskId)).toEqual([readSchedule(file).lastTaskId]);
      });
    } finally {
      await stop(daemon);
    }
    expect(readLockHolder(projectDir)).toBeNull();
    expect(spawned()).toHaveLength(skip ? 0 : 1);
    const afterDaemon = readSchedule(file);
    const afterDaemonTaskIds = scheduledTaskIds();
    expect(afterDaemonTaskIds).toHaveLength(skip ? 1 : 2);

    const restartTime = { now: T0 + 3 * DAY + 2 * HOUR };
    const restarted = desktopSide(restartTime);
    try {
      await restarted.tick();
      expect(readLockHolder(projectDir)?.kind).toBe('desktop');
      expect(restarted.createTask).not.toHaveBeenCalled();
      expect(readSchedule(file)).toEqual(afterDaemon);
      expect(scheduledTaskIds()).toEqual(afterDaemonTaskIds);

      if (skip) {
        restartTime.now = T0 + 4 * DAY + 60_000;
        await restarted.tick();
        expect(restarted.createTask).toHaveBeenCalledTimes(1);
        const next = readSchedule(file);
        expect(next.nextRunAt).toBe(T0 + 5 * DAY);
        expect(next.history.map((record) => record.kind)).toEqual(['started', 'skipped_missed', 'started']);
        expect(next.history.at(-1)).toMatchObject({ taskId: next.lastTaskId, at: restartTime.now });
      }
      expect(scheduledTaskIds()).toHaveLength(2);
    } finally {
      restarted.release();
    }
  });

  it('blocks a due desktop tick while the daemon holds the lock, then does not replay the daemon run', async () => {
    const file = writeSchedule({ projectId });
    const initial = readSchedule(file);
    const desktop = desktopSide({ now: T0 });
    // Hold the daemon just before the due time so the desktop sees a still-due schedule.
    let daemonTime = T0 - 1;
    try {
      const daemon = serveSchedules(() => daemonTime);
      try {
        await vi.waitFor(() => expect(signalHandler).toBeDefined());
        const holder = readLockHolder(projectDir);
        expect(holder?.kind).toBe('daemon');
        await desktop.tick();
        expect(desktop.canRun).toHaveReturnedWith(false);
        expect(desktop.canRun).not.toHaveReturnedWith(true);
        expect(desktop.createTask).not.toHaveBeenCalled();
        expect(readLockHolder(projectDir)?.token).toBe(holder?.token);
        expect(readSchedule(file)).toEqual(initial);
        expect(scheduledTaskIds()).toEqual([]);

        daemonTime = T0;
        await vi.waitFor(() => {
          expect(readSchedule(file)).toMatchObject({ nextRunAt: T0 + DAY, history: [{ kind: 'started' }] });
          expect(spawned().map((bridge) => bridge.taskId)).toEqual([readSchedule(file).lastTaskId]);
        });
      } finally {
        await stop(daemon);
      }
      expect(readLockHolder(projectDir)).toBeNull();
      const afterDaemon = readSchedule(file);
      await desktop.tick();
      expect(desktop.canRun).toHaveReturnedWith(true);
      expect(readLockHolder(projectDir)?.kind).toBe('desktop');
      expect(desktop.createTask).not.toHaveBeenCalled();
      expect(readSchedule(file)).toEqual(afterDaemon);
      expect(scheduledTaskIds()).toEqual([afterDaemon.lastTaskId]);
      expect(spawned()).toHaveLength(1);
    } finally {
      desktop.release();
    }
  });
});

describe('runServe stop requests', () => {
  const locksDir = () => path.join(projectDir, '.auto-claude', '.locks');
  const requestFile = (id: string) => path.join(locksDir(), `stop-request-${id}.json`);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const byTask = (id: string) => spawned().find((b) => b.taskId === id) as FakeBridge;

  it('stops only the requested task and leaves it in human_review (stopped)', async () => {
    makeSpec('001-a', 'queue', {
      phases: [{ name: 'p', subtasks: [{ id: 's1', status: 'completed' }, { id: 's2', status: 'in_progress' }] }],
    });
    makeSpec('002-b');
    const p = serve({ safetyIntervalMs: 20 });
    await vi.waitFor(() => expect(spawned()).toHaveLength(2));
    const file = writeStopRequest(projectDir, { specId: '001-a', requeue: false });
    await vi.waitFor(() => expect(plan('001-a').status).toBe('human_review'));
    expect(plan('001-a').reviewReason).toBe('stopped');
    expect(plan('001-a').phases[0].subtasks.map((s: { status: string }) => s.status)).toEqual(['completed', 'pending']);
    expect(byTask('001-a').terminate).toHaveBeenCalled();
    expect(byTask('002-b').terminate).not.toHaveBeenCalled();
    expect(plan('002-b').status).toBe('in_progress');
    expect(existsSync(file)).toBe(false);
    expect(out.join('')).toContain('001-a stopped by request');
    await sleep(150);
    expect(spawned()).toHaveLength(2);
    expect(plan('001-a').status).toBe('human_review');
    expect(webhook).not.toHaveBeenCalled();
    expect(writeback).not.toHaveBeenCalled();
    await stop(p);
  });

  it('requeue: true puts the task back in the queue and the daemon picks it up again', async () => {
    makeSpec('001-a');
    const p = serve({ safetyIntervalMs: 20 });
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    writeStopRequest(projectDir, { specId: '001-a', requeue: true });
    await vi.waitFor(() => expect(spawned()).toHaveLength(2));
    expect(spawned().map((b) => b.taskId)).toEqual(['001-a', '001-a']);
    expect(out.join('')).toContain('001-a stopped by request, back in the queue');
    expect(webhook).not.toHaveBeenCalled();
    expect(writeback).not.toHaveBeenCalled();
    await stop(p);
  });

  it('ignores a request for a task that is not running', async () => {
    makeSpec('001-a');
    const p = serve({ safetyIntervalMs: 20 });
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    const file = writeStopRequest(projectDir, { specId: '999-none', requeue: false });
    await vi.waitFor(() => expect(existsSync(file)).toBe(false));
    expect(out.join('')).toContain('Stop requested for 999-none, but it is not running');
    expect(spawned()[0].terminate).not.toHaveBeenCalled();
    expect(plan('001-a').status).toBe('in_progress');
    await stop(p);
  });

  it('ignores bad names, corrupt JSON and symlinks without following them', async () => {
    makeSpec('001-a');
    const p = serve({ safetyIntervalMs: 20 });
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    const outside = path.join(projectDir, 'outside.json');
    writeFileSync(outside, JSON.stringify({ specId: '001-a', requeue: false }));
    const badName = path.join(locksDir(), 'stop-request-bad name.json');
    const corrupt = requestFile('002-x');
    const link = requestFile('001-a');
    writeFileSync(badName, JSON.stringify({ specId: '001-a', requeue: false }));
    writeFileSync(corrupt, '{not json');
    symlinkSync(outside, link);
    await vi.waitFor(() => {
      expect(existsSync(badName)).toBe(false);
      expect(existsSync(corrupt)).toBe(false);
      expect(lstatSyncOrNull(link)).toBe(false);
    });
    expect(existsSync(outside)).toBe(true);
    expect(spawned()[0].terminate).not.toHaveBeenCalled();
    expect(plan('001-a').status).toBe('in_progress');
    await stop(p);
  });

  it('discards a stale request present before startup', async () => {
    makeSpec('001-a');
    const file = writeStopRequest(projectDir, { specId: '001-a', requeue: false });
    const p = serve({ safetyIntervalMs: 20 });
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    expect(existsSync(file)).toBe(false);
    await sleep(150);
    expect(spawned()[0].terminate).not.toHaveBeenCalled();
    expect(plan('001-a').status).toBe('in_progress');
    await stop(p);
  });
});

function lstatSyncOrNull(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

describe('runServe source write-back', () => {
  // zeenha fork: exercise the outcome gates with Linear state changes explicitly enabled.
  const linearConfig = {
    ...baseConfig(),
    writeback: { linear: { enabled: true, transitionOnReview: true, transitionStateName: 'In Review' } },
  };

  it('writes back once from settle with the event and spec dirs, and the runner does not', async () => {
    makeSpec('001-a');
    const p = serve({ config: { writeback: { github: true } } });
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    spawned()[0].finish([{ type: 'QA_MAX_ITERATIONS' }]);
    await vi.waitFor(() => expect(writeback).toHaveBeenCalledTimes(1));
    const input = writeback.mock.calls[0][0];
    expect(input.event).toBe('blocked');
    expect(input.title).toBe('001-a');
    expect(input.specDirs).toContain(specDir('001-a'));
    expect(input.settings.issue.github).toBe(true);
    await stop(p);
    expect(writeback).toHaveBeenCalledTimes(1);
  });

  it('passes the Linear transition settings for a review-ready task', async () => {
    makeSpec('001-a');
    const p = serve({ config: linearConfig });
    try {
      await vi.waitFor(() => expect(spawned()).toHaveLength(1));
      spawned()[0].finish([{ type: 'QA_PASSED' }]);
      await vi.waitFor(() => expect(writeback).toHaveBeenCalledOnce());
    } finally {
      await stop(p);
    }
    expect(writeback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: '001-a',
      event: 'review_ready',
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
    ['CODING_FAILED', 'failed'],
    ['QA_MAX_ITERATIONS', 'blocked'],
  ])('dispatches %s as %s with Linear transitions enabled', async (type, event) => {
    makeSpec('001-a');
    const p = serve({ config: linearConfig });
    try {
      await vi.waitFor(() => expect(spawned()).toHaveLength(1));
      spawned()[0].finish([{ type }]);
      await vi.waitFor(() => expect(writeback).toHaveBeenCalledOnce());
    } finally {
      await stop(p);
    }
    expect(writeback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event, title: '001-a' }));
  });

  it('reports an account pause to the webhook as account_required and does not write it back', async () => {
    makeSpec('001-a');
    const p = serve({ config: linearConfig });
    try {
      await vi.waitFor(() => expect(spawned()).toHaveLength(1));
      spawned()[0].finish([{ type: 'PHASE_ACCOUNT_UNAVAILABLE', error: 'no account for openai' }], 3);
      await vi.waitFor(() => expect(webhook).toHaveBeenCalledOnce());
    } finally {
      await stop(p);
    }
    expect(plan('001-a').status).toBe('human_review');
    expect(plan('001-a').reviewReason).toBe('account_required');
    expect(webhook.mock.calls[0][1]).toMatchObject({ status: 'human_review', reviewReason: 'account_required' });
    expect(writeback).not.toHaveBeenCalled();
  });

  it('does not write back for an interrupted run', async () => {
    makeSpec('001-a');
    const p = serve({ config: linearConfig });
    try {
      await vi.waitFor(() => {
        expect(signalHandler).toBeDefined();
        expect(spawned()).toHaveLength(1);
      });
    } finally {
      await stop(p);
    }
    expect(bridges[0].terminate).toHaveBeenCalledOnce();
    expect(plan('001-a').status).toBe('queue');
    expect(writeback).not.toHaveBeenCalled();
  });

  it('refuses to start with a blank Linear state name', async () => {
    makeSpec('001-a');
    const configPath = path.join(projectDir, 'headless-config.json');
    writeFileSync(configPath, JSON.stringify({
      writeback: { linear: { ...linearConfig.writeback.linear, transitionStateName: '' } },
    }));

    await expect(serve({ config: undefined, configPath })).resolves.toBe(EXIT_ERROR);
    expect(err.join('')).toContain('writeback.linear.transitionStateName');
    expect(bridges).toHaveLength(0);
    expect(writeback).not.toHaveBeenCalled();
  });

  it('delivers a Linear comment then a state change and reports separate receipts', async () => {
    const specId = '001-linear';
    const issueId = 'fixture-issue';
    const stateId = 'fixture-state';
    makeSpec(specId, 'queue', {}, { sourceType: 'linear', linearIssueId: issueId });
    writeFileSync(path.join(projectDir, '.auto-claude', '.env'), 'LINEAR_API_KEY=fixture-key\n');
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { commentCreate: { success: true } } }))
      .mockResolvedValueOnce(Response.json({ data: {
        issue: { team: { states: { nodes: [{ id: stateId, name: 'In Review' }] } } },
      } }))
      .mockResolvedValueOnce(Response.json({ data: { issueUpdate: { success: true } } }));
    vi.stubGlobal('fetch', fetchMock);

    const p = serve({ config: linearConfig, dispatchWriteback: undefined, json: true });
    try {
      await vi.waitFor(() => expect(spawned()).toHaveLength(1));
      spawned()[0].finish([{ type: 'QA_PASSED' }]);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    } finally {
      await stop(p);
    }

    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toMatchObject([
      { query: expect.stringContaining('commentCreate'), variables: { input: { issueId } } },
      { query: expect.stringMatching(/issue\(id: \$id\)\s*\{\s*team\s*\{\s*states/), variables: { id: issueId } },
      { query: expect.stringContaining('issueUpdate'), variables: { id: issueId, input: { stateId } } },
    ]);
    const records = out.join('').trim().split('\n').map((line) => JSON.parse(line));
    const deliveries = records.filter((record) => record.type === 'delivery-receipts');
    expect(deliveries).toMatchObject([{ taskId: specId, spec: specId }]);
    const { receipts } = deliveries[0];
    expect(receipts).toHaveLength(2);
    expect(receipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'linear', operation: 'issue_comment', status: 'delivered' }),
      expect.objectContaining({ provider: 'linear', operation: 'issue_transition', status: 'delivered' }),
    ]));
  });

  it('still sends the webhook when write-back throws', async () => {
    makeSpec('001-a');
    writeback.mockRejectedValue(new Error('boom'));
    const p = serve();
    await vi.waitFor(() => expect(spawned()).toHaveLength(1));
    spawned()[0].finish([{ type: 'QA_PASSED' }]);
    await vi.waitFor(() => expect(writeback).toHaveBeenCalledTimes(1));
    expect(webhook).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(out.join('')).toContain('Write-back for 001-a failed'));
    await stop(p);
  });
});


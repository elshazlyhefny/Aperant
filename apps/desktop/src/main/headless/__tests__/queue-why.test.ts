/** zeenha fork: exercise read-only queue reports against the daemon's on-disk format. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueDiagnosticsSnapshot, QueuedTaskDiagnostic, QueueWaitReasonCode } from '../../../shared/types/task-queue';
import { acquireProjectQueueLock, getQueueLockPath } from '../../utils/project-queue-lock';
import {
  getQueueDiagnosticsPath, QUEUE_DIAGNOSTICS_MAX_AGE_MS, writeQueueDiagnosticsSnapshot,
} from '../../utils/queue-diagnostics-file';
import { explainQueue, renderQueueWhyJson, renderQueueWhyText } from '../queue-why';

const workers = vi.hoisted(() => ({ WorkerBridgeCore: vi.fn(), Worker: vi.fn() }));
vi.mock('../../ai/agent/worker-bridge-core', () => ({ WorkerBridgeCore: workers.WorkerBridgeCore }));
vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  return { ...actual, Worker: workers.Worker, default: { ...actual, Worker: workers.Worker } };
});

const NOW = Date.parse('2026-11-27T10:00:00.000Z');
const RETRY = NOW + 60_000;
const PROJECT_ID = 'headless:inspected-project';
const DAEMON_PROJECT_ID = 'daemon-project-id';
const host = { now: () => NOW, hostname: 'build-01', isPidAlive: () => true };

function diagnostic(taskId: string, primary: QueueWaitReasonCode, fields: Partial<QueuedTaskDiagnostic> = {}): QueuedTaskDiagnostic {
  return { taskId, projectId: DAEMON_PROJECT_ID, primary, reasons: [primary], ...fields };
}

let projectPath: string;

function makeLock(kind: 'daemon' | 'desktop' = 'daemon') {
  const result = acquireProjectQueueLock(projectPath, kind, host);
  if (!result.ok) throw new Error('Could not acquire fixture lock');
  return result.lock;
}

function writeSnapshot(token: string, tasks: QueuedTaskDiagnostic[], overrides: Partial<QueueDiagnosticsSnapshot> = {}) {
  writeQueueDiagnosticsSnapshot(projectPath, {
    version: 1, projectPath, projectId: DAEMON_PROJECT_ID,
    owner: { kind: 'daemon', label: 'daemon (build-01)', token },
    evaluatedAt: NOW, maxParallelTasks: 2, inProgressCount: 2, tasks,
    ...overrides,
  });
}

function writeTask(specId: string, status: string): string {
  const dir = path.join(projectPath, '.auto-claude', 'specs', specId);
  mkdirSync(dir, { recursive: true });
  const plan = path.join(dir, 'implementation_plan.json');
  writeFileSync(plan, JSON.stringify({ feature: 'Fixture task', status, phases: [] }));
  return plan;
}

function explain(specQuery?: string, overrides: Partial<typeof host> = {}) {
  const report = explainQueue({ projectPath, projectId: PROJECT_ID, specQuery, ...host, ...overrides });
  if ('error' in report) throw new Error(report.error);
  return { json: JSON.parse(renderQueueWhyJson(report)), text: renderQueueWhyText(report) };
}

function fileState(file: string) {
  return { content: readFileSync(file, 'utf8'), mtime: statSync(file).mtimeMs };
}

describe('headless queue why', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    projectPath = mkdtempSync(path.join(tmpdir(), 'queue-why-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('reports the daemon’s dependency, parallel and capacity decisions with labeled retry times', () => {
    const { holder } = makeLock();
    const tasks = [
      diagnostic('002-dependent', 'dependencies', {
        blockers: [{ taskId: '001-parent', title: 'Prepare schema', reason: 'not_finished' }],
      }),
      diagnostic('003-parallel', 'parallel_limit', { reasons: ['parallel_limit', 'awaiting_pass'] }),
      diagnostic('004-known', 'account_capacity', { retryKind: 'known_reset', retryAt: RETRY }),
      diagnostic('005-estimated', 'account_capacity', { retryKind: 'estimated_backoff', retryAt: RETRY }),
      diagnostic('006-unavailable', 'account_capacity', { retryKind: 'unavailable' }),
    ];
    writeSnapshot(holder.token, tasks);
    const { json, text } = explain();
    expect(json).toEqual({
      version: 1, projectId: PROJECT_ID, state: 'ok', owner: { kind: 'daemon', label: 'daemon (build-01)' },
      evaluatedAt: NOW, maxParallelTasks: 2, inProgressCount: 2,
      tasks: tasks.map((task) => ({ ...task, projectId: PROJECT_ID })),
    });
    expect(text).toContain('002-dependent: waiting for dependencies: 001-parent (Prepare schema) not finished');
    expect(text).toContain('003-parallel: parallel limit reached (2/2); waiting for the next queue pass');
    expect(text).toContain('004-known: waiting for account capacity, known reset at 2026-11-27T10:01:00.000Z');
    expect(text).toContain('005-estimated: waiting for account capacity, estimated retry around 2026-11-27T10:01:00.000Z');
    expect(text).toContain('006-unavailable: waiting for account capacity, retry time unavailable');
  });

  it('filters to the resolved queued task and neither explains non-queued tasks nor guesses about new ones', () => {
    const { holder } = makeLock();
    const task = diagnostic('001-waiting', 'parallel_limit');
    writeSnapshot(holder.token, [task, diagnostic('003-not-queued', 'parallel_limit')]);
    writeTask('001-waiting', 'queue');
    writeTask('002-new', 'queue');
    writeTask('003-not-queued', 'in_progress');
    expect(explain('001').json).toMatchObject({
      specId: '001-waiting', status: 'queue', tasks: [{ ...task, projectId: PROJECT_ID }],
    });
    expect(explain('003')).toEqual({
      json: { specId: '003-not-queued', status: 'in_progress', queued: false },
      text: '003-not-queued: not queued (status: in_progress)\n',
    });
    expect(explain('002')).toMatchObject({
      json: { state: 'ok', specId: '002-new', status: 'queue', evaluated: false, tasks: [] },
      text: '002-new: not evaluated by the daemon yet\n',
    });
  });

  it('discards the outgoing daemon’s snapshot when the queue lock changes hands', () => {
    const old = makeLock();
    writeSnapshot(old.holder.token, [diagnostic('001-waiting', 'parallel_limit')]);
    old.release();
    makeLock();
    const { json, text } = explain();
    expect(json).toMatchObject({ state: 'diagnostics_stale', detail: 'token_mismatch', tasks: [] });
    expect(text).toContain('the queue owner changed');
  });

  it('reports absent, desktop and unpublished daemon ownership without explaining tasks', () => {
    writeSnapshot('previous-daemon-token', [diagnostic('001-waiting', 'parallel_limit')]);
    expect(explain()).toMatchObject({
      json: { state: 'owner_unavailable', detail: 'no_daemon', tasks: [] },
      text: 'Queue diagnostics unavailable: no serve daemon is running\n',
    });
    const desktop = makeLock('desktop');
    expect(explain()).toMatchObject({
      json: { state: 'owner_unavailable', detail: 'desktop_owner', tasks: [] },
      text: 'Queue diagnostics unavailable: the desktop app runs this queue; see the board\n',
    });
    desktop.release();
    makeLock();
    writeFileSync(getQueueDiagnosticsPath(projectPath), 'unreadable snapshot');
    expect(explain().json).toMatchObject({ state: 'owner_unavailable', detail: 'no_snapshot', tasks: [] });
  });

  it('discards expired, foreign-project and dead-owner diagnostics', () => {
    const { holder } = makeLock();
    const tasks = [diagnostic('001-waiting', 'awaiting_pass')];
    writeSnapshot(holder.token, tasks, { evaluatedAt: NOW - QUEUE_DIAGNOSTICS_MAX_AGE_MS - 1 });
    expect(explain().json).toMatchObject({ state: 'diagnostics_stale', detail: 'too_old', tasks: [] });
    writeSnapshot(holder.token, tasks, { projectPath: path.dirname(projectPath) });
    expect(explain().json).toMatchObject({ state: 'diagnostics_stale', detail: 'other_project', tasks: [] });
    writeSnapshot(holder.token, tasks);
    expect(explain(undefined, { isPidAlive: () => false }).json)
      .toMatchObject({ state: 'diagnostics_stale', detail: 'holder_stale', tasks: [] });
  });

  it('redacts blocker titles and lock tokens without changing files, starting workers or fetching', () => {
    const { holder } = makeLock();
    const plan = writeTask('002-dependent', 'queue');
    const url = 'https://example.test/fake-url-secret';
    const key = `sk-ant-${'test'.repeat(6)}`;
    const privateReason = 'Raw provider authorization error';
    const task = {
      ...diagnostic('002-dependent', 'dependencies', {
        blockers: [{ taskId: '001-parent', title: `Use ${url} ${key} ${holder.token}`, reason: 'not_finished' }],
      }),
      capacityBlockedReason: privateReason,
    };
    writeSnapshot(holder.token, [task], { owner: { kind: 'daemon', label: `daemon ${holder.token}`, token: holder.token } });
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch in why'));
    const lock = getQueueLockPath(projectPath);
    const snapshot = getQueueDiagnosticsPath(projectPath);
    const lockDir = path.dirname(lock);
    const before = [fileState(lock), fileState(snapshot), fileState(plan), readdirSync(lockDir).sort()];

    const { json, text } = explain('002');
    const jsonText = JSON.stringify(json);
    expect(json.owner).toEqual({ kind: 'daemon', label: 'daemon [REDACTED]' });
    for (const output of [text, jsonText]) {
      expect(output).toContain('Use [REDACTED_URL] [REDACTED] [REDACTED]');
      expect(output).not.toContain(url);
      expect(output).not.toContain(key);
      expect(output).not.toContain(holder.token);
      expect(output).not.toContain(privateReason);
    }
    expect([fileState(lock), fileState(snapshot), fileState(plan), readdirSync(lockDir).sort()]).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
    expect(workers.WorkerBridgeCore).not.toHaveBeenCalled();
    expect(workers.Worker).not.toHaveBeenCalled();
  });


  it('names the running task that changes the same files, with credentials masked', () => {
    const { holder } = makeLock();
    writeSnapshot(holder.token, [
      diagnostic('002-b', 'file_overlap', { overlapsWith: { taskId: '001-a', title: 'Use Bearer abc.def' } }),
    ]);
    const { json, text } = explain();
    expect(json.tasks[0]).toMatchObject({ primary: 'file_overlap', overlapsWith: { taskId: '001-a' } });
    expect(text).toBe('002-b: waiting for running task 001-a (Use Bearer [REDACTED]), which changes the same files\n');
  });
});

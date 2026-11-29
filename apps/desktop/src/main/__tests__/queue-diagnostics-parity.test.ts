/** zeenha fork: verify desktop and CLI diagnostics against the same daemon queue decisions. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DEFAULT_PROJECT_SETTINGS } from '../../shared/constants/config';
import en from '../../shared/i18n/locales/en/tasks.json';
import fr from '../../shared/i18n/locales/fr/tasks.json';
import type { Project, Task } from '../../shared/types';
import { type QueuedTaskDiagnostic, QUEUE_WAIT_REASON_CODES } from '../../shared/types/task-queue';
import { explainQueue, renderQueueWhyJson } from '../headless/queue-why';
import { resolveQueueWaitDiagnostics } from '../queue-diagnostics-resolver';
import { TaskQueueManager } from '../task-queue-manager';
import { getQueueLockPath, type QueueLockHolder, readLockHolder } from '../utils/project-queue-lock';
import { readQueueDiagnosticsSnapshot, writeQueueDiagnosticsSnapshot } from '../utils/queue-diagnostics-file';

// Only replace the desktop defaults. Both readers use the real file format and freshness policy.
vi.mock('../desktop-queue-lock', () => ({ getHeldQueueLockToken: vi.fn() }));
vi.mock('../project-store', () => ({ projectStore: { getProject: vi.fn() } }));

const NOW = Date.parse('2026-01-01T12:00:00Z');
const RETRY_AT = NOW + 60_000;
const DESKTOP_ID = 'desktop-project';
const OUTGOING_TOKEN = 'fixture-outgoing-owner-token';
const INCOMING_TOKEN = 'fixture-incoming-owner-token';
const SECRET = 'fixture-provider-auth-secret';
const CAPACITY_REASON = `Raw provider error: authentication rejected for ${SECRET}`;

function makeTask(projectId: string, id: string, status: Task['status'], ageOrder: number): Task {
  return {
    id,
    specId: id,
    title: id,
    description: '',
    projectId,
    status,
    subtasks: [],
    logs: [],
    createdAt: new Date(NOW - 10_000 + ageOrder),
    updatedAt: new Date(NOW)
  };
}

it('reports the same owner decisions on desktop and CLI and rejects them after turnover', () => {
  const projectPath = mkdtempSync(join(tmpdir(), 'queue-parity-'));
  const project: Project = {
    id: `headless:${realpathSync(projectPath)}`,
    name: 'Queue parity fixture',
    path: projectPath,
    autoBuildPath: '.auto-claude',
    settings: { ...DEFAULT_PROJECT_SETTINGS, maxParallelTasks: 1 },
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW)
  };
  const prerequisite = makeTask(project.id, '001-prerequisite', 'backlog', 1);
  const dependent = makeTask(project.id, '002-dependent', 'queue', 2);
  dependent.metadata = { taskDependencies: [prerequisite.id] };
  const waiting = makeTask(project.id, '003-waiting', 'queue', 3);
  const running = makeTask(project.id, '004-running', 'in_progress', 4);
  const promote = vi.fn(async () => ({ success: true }));
  const checkCapacity = vi.fn(async () => ({ ok: true as const }));
  const daemon = new TaskQueueManager({
    getProjects: () => [project],
    getTasks: () => [waiting, running, dependent, prerequisite],
    promote,
    checkCapacity
  });
  const holder: QueueLockHolder = {
    kind: 'daemon',
    token: OUTGOING_TOKEN,
    pid: 42,
    host: 'queue-parity-fixture',
    startedAt: new Date(NOW).toISOString(),
    heartbeatAt: new Date(NOW).toISOString()
  };
  const localDiagnostics = vi.fn(() => {
    throw new Error('Do not evaluate the inactive desktop queue');
  });
  const clock = { now: () => NOW, isPidAlive: () => true };
  const desktopDeps = {
    ...clock,
    hostname: () => holder.host,
    getProject: (id: string) => (id === DESKTOP_ID ? { path: projectPath } : undefined),
    manager: { getQueueDiagnostics: localDiagnostics },
    getOwnToken: () => undefined,
    readLockHolder,
    readSnapshot: readQueueDiagnosticsSnapshot
  };
  const publish = () => {
    writeQueueDiagnosticsSnapshot(
      projectPath,
      daemon.getQueueDiagnostics(project.id, { kind: 'daemon', label: 'daemon', token: holder.token }, NOW)
    );
  };
  const readBoth = () => {
    const desktop = resolveQueueWaitDiagnostics(DESKTOP_ID, desktopDeps);
    const report = explainQueue({ ...clock, projectPath, projectId: project.id, hostname: holder.host });
    if ('error' in report) throw new Error(report.error);
    const cliJson = renderQueueWhyJson(report);
    for (const output of [JSON.stringify(desktop), cliJson]) {
      for (const forbidden of [SECRET, 'Raw provider error', OUTGOING_TOKEN, INCOMING_TOKEN]) {
        expect(output).not.toContain(forbidden);
      }
    }
    return { desktop, cli: JSON.parse(cliJson) as { tasks: QueuedTaskDiagnostic[] } };
  };
  const expectFreshParity = () => {
    const { desktop, cli } = readBoth();
    if (desktop.state !== 'ok') throw new Error(`Expected a fresh desktop snapshot, got ${desktop.detail}`);
    expect(desktop.snapshot.projectId).toBe(DESKTOP_ID);
    expect(cli).toMatchObject({ state: 'ok', version: 1, projectId: project.id, owner: desktop.snapshot.owner });
    expect(cli.tasks.map((task) => task.projectId)).toEqual([project.id, project.id]);
    expect(desktop.snapshot.tasks).toEqual(cli.tasks.map((task) => ({ ...task, projectId: DESKTOP_ID })));
    for (const task of [...desktop.snapshot.tasks, ...cli.tasks]) {
      for (const code of [task.primary, ...task.reasons]) expect(QUEUE_WAIT_REASON_CODES).toContain(code);
    }
    return desktop.snapshot.tasks;
  };

  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  try {
    publish();
    const lockPath = getQueueLockPath(projectPath);
    writeFileSync(lockPath, JSON.stringify(holder));
    expect(expectFreshParity()).toMatchObject([
      {
        taskId: dependent.id,
        primary: 'dependencies',
        reasons: ['dependencies', 'parallel_limit'],
        blockers: [{ taskId: prerequisite.id, reason: 'not_finished' }]
      },
      { taskId: waiting.id, primary: 'parallel_limit', reasons: ['parallel_limit'] }
    ]);

    // The running task stops for lack of account capacity, freeing the parallel slot.
    running.status = 'human_review';
    daemon.reportCapacityExhausted(project.id, CAPACITY_REASON, RETRY_AT);
    expect(daemon.getState(project.id).capacityBlockedReason).toBe(CAPACITY_REASON);
    publish();
    expect(expectFreshParity()).toMatchObject([
      { taskId: dependent.id, primary: 'dependencies', reasons: ['dependencies', 'account_capacity'] },
      {
        taskId: waiting.id,
        primary: 'account_capacity',
        reasons: ['account_capacity'],
        retryAt: RETRY_AT,
        retryKind: 'known_reset'
      }
    ]);

    writeFileSync(lockPath, JSON.stringify({ ...holder, token: INCOMING_TOKEN }));
    const { desktop, cli } = readBoth();
    expect(desktop).toMatchObject({ state: 'diagnostics_stale', detail: 'token_mismatch' });
    expect(desktop).not.toHaveProperty('snapshot');
    expect(cli).toMatchObject({ state: 'diagnostics_stale', detail: 'token_mismatch', tasks: [] });
    expect(localDiagnostics).not.toHaveBeenCalled();
    expect(promote).not.toHaveBeenCalled();
    expect(checkCapacity).not.toHaveBeenCalled();
  } finally {
    daemon.dispose();
    vi.useRealTimers();
    rmSync(projectPath, { recursive: true, force: true });
  }
});

it.each([['en', en], ['fr', fr]] as const)('has a %s label and hint for every shared wait reason', (_locale, tasks) => {
  for (const code of QUEUE_WAIT_REASON_CODES) {
    expect(tasks.queueWait.reasons).toHaveProperty(code, {
      label: expect.stringMatching(/\S/),
      hint: expect.stringMatching(/\S/)
    });
  }
});

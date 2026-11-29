// zeenha fork: verify crash recovery and runtime handoff against real files and locks.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AUTO_BUILD_PATHS, getSpecsDir } from '../../shared/constants/config';
import type { MissedRunPolicy, ScheduleCadence } from '../../shared/types/schedule';
import { isWindows } from '../platform';
import { createScheduleFileStore, type ScheduleFileStore } from '../schedule-file-store';
import type { OccurrenceFaultPoint } from '../schedule-occurrence';
import { readLockHolder, type QueueLockKind } from '../utils/project-queue-lock';
import type { HarnessArgs, HarnessResult } from './fixtures/schedule-dispatch-harness';

const FIRST_DUE = Date.UTC(2026, 0, 1);
const CRASH_NOW = FIRST_DUE + 30_000;
const RESTART_NOW = FIRST_DUE + 60_000;
const LATE_NOW = FIRST_DUE + 2 * 60 * 60_000;
const SCHEDULE_ID = 'test-schedule';
const TEST_TIMEOUT = 60_000;
const METADATA_FILE = 'task_metadata.json';
const { REQUIREMENTS, IMPLEMENTATION_PLAN } = AUTO_BUILD_PATHS;
const FILES_AT_CRASH: Record<OccurrenceFaultPoint, string[]> = {
  'after-allocate': [],
  'after-metadata': [METADATA_FILE],
  'after-requirements': [REQUIREMENTS, METADATA_FILE],
  'after-commit': [IMPLEMENTATION_PLAN, REQUIREMENTS, METADATA_FILE],
};

function runnableOccurrence({ tasks }: HarnessResult) {
  return tasks.filter(({ status, metadata }) =>
    (status === 'queue' || status === 'in_progress') &&
    metadata?.scheduleId === SCHEDULE_ID && metadata.scheduledFor === FIRST_DUE
  );
}

function onlySchedule({ schedules }: HarnessResult) {
  expect(schedules).toHaveLength(1);
  expect(schedules[0].id).toBe(SCHEDULE_ID);
  return schedules[0];
}

function expectStarted(result: HarnessResult, now = RESTART_NOW) {
  const runnable = runnableOccurrence(result);
  expect(runnable).toHaveLength(1);
  const [task] = runnable;
  const schedule = onlySchedule(result);
  expect(schedule.history).toEqual([expect.objectContaining({ kind: 'started', taskId: task.id, at: now })]);
  expect(schedule.lastTaskId).toBe(task.id);
  expect(schedule.lastRunAt).toBe(now);
  expect(schedule.nextRunAt).toBeGreaterThan(now);
  return task;
}

describe.skipIf(isWindows())('schedule dispatch crash recovery', () => {
  let buildDir: string | undefined;
  let outfile: string;
  let projectDir: string;
  let specsDir: string;
  let schedulesPath: string;
  let store: ScheduleFileStore;

  beforeAll(async () => {
    const { build } = await import('esbuild');
    buildDir = mkdtempSync(path.join(tmpdir(), 'schedule-dispatch-harness-'));
    outfile = path.join(buildDir, 'harness.cjs');
    await build({
      entryPoints: [fileURLToPath(new URL('./fixtures/schedule-dispatch-harness.ts', import.meta.url))],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      outfile,
      external: ['electron'],
      logLevel: 'silent',
    });
  }, TEST_TIMEOUT);

  afterAll(() => {
    if (buildDir) rmSync(buildDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    projectDir = mkdtempSync(path.join(tmpdir(), 'schedule-dispatch-project-'));
    specsDir = path.join(projectDir, getSpecsDir(undefined));
    mkdirSync(specsDir, { recursive: true });
    schedulesPath = path.join(projectDir, 'schedules.json');
    store = createScheduleFileStore(schedulesPath);
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  function specDirs(): string[] {
    return readdirSync(specsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  }

  async function runHarness(role: QueueLockKind, now: number, fault?: OccurrenceFaultPoint) {
    const args: HarnessArgs = { role, projectDir, schedulesPath, now, fault };
    const child = spawn(process.execPath, [outfile, JSON.stringify(args)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const diagnostics = () => `${role} harness (${fault ?? 'restart'})\nstdout: ${stdout}\nstderr: ${stderr}`;
    let timedOut = false;
    // Allow time for the spec-numbering lock's own timeout, but never leak a hung child.
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 45_000);
    try {
      // 'exit' means the PID has been reaped; 'close' means both streams have drained.
      const [[code, signal]] = await Promise.all([once(child, 'exit'), once(child, 'close')]);
      if (timedOut) throw new Error('Harness timed out');
      return { code, signal, stdout, diagnostics: diagnostics(), pid: child.pid };
    } catch (error) {
      throw new Error(diagnostics(), { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  async function crash(fault: OccurrenceFaultPoint, role: QueueLockKind = 'daemon', missedRunPolicy: MissedRunPolicy = 'catch_up') {
    const schedule = await store.insertSchedule({
      id: SCHEDULE_ID,
      projectId: `desktop:${projectDir}`,
      name: 'Recurring test task',
      enabled: true,
      cadence: { kind: 'interval', everyMinutes: 30 },
      missedRunPolicy,
      template: { title: 'Recurring task', description: 'A task for the crash recovery test', tokenBudget: 200_000 },
      createdAt: FIRST_DUE,
      updatedAt: FIRST_DUE,
      nextRunAt: FIRST_DUE,
      history: [],
    });
    const run = await runHarness(role, CRASH_NOW, fault);
    expect({ code: run.code, signal: run.signal }, run.diagnostics).toEqual({ code: null, signal: 'SIGKILL' });
    expect(readLockHolder(projectDir)).toMatchObject({ kind: role, pid: run.pid });
    expect(store.getSchedule(SCHEDULE_ID)).toEqual(schedule);
    const dirs = specDirs();
    expect(dirs).toHaveLength(1);
    expect(readdirSync(path.join(specsDir, dirs[0])).sort()).toEqual([...FILES_AT_CRASH[fault]].sort());
    return dirs[0];
  }

  async function restart(now = RESTART_NOW): Promise<HarnessResult> {
    const run = await runHarness('daemon', now);
    expect({ code: run.code, signal: run.signal }, run.diagnostics).toEqual({ code: 0, signal: null });
    expect(readLockHolder(projectDir)).toBeNull();
    const lines = run.stdout.split('\n');
    expect(lines, run.diagnostics).toHaveLength(2);
    expect(lines[1], run.diagnostics).toBe('');
    try {
      return JSON.parse(lines[0]) as HarnessResult;
    } catch (error) {
      throw new Error(run.diagnostics, { cause: error });
    }
  }

  it('creates a new queued task after an allocation-only crash and leaves the empty directory inert', async () => {
    const emptySpecId = await crash('after-allocate');
    const result = await restart();
    const task = expectStarted(result);
    expect(task.id).not.toBe(emptySpecId);
    expect(specDirs().sort()).toEqual([emptySpecId, task.id].sort());
    expect(readdirSync(path.join(specsDir, emptySpecId))).toEqual([]);
    const inertTask = result.tasks.find(({ id }) => id === emptySpecId);
    expect(inertTask?.status).toBe('backlog');
    expect(inertTask?.metadata).toBeUndefined();
  }, TEST_TIMEOUT);

  it.each([
    ['daemon', 'after-metadata'],
    ['daemon', 'after-requirements'],
    ['desktop', 'after-metadata'],
  ] as const)('repairs the same task in place after a %s crash at %s', async (role, fault) => {
    const partialSpecId = await crash(fault, role);
    const result = await restart();
    expect(expectStarted(result)).toMatchObject({ id: partialSpecId, status: 'queue' });
    expect(specDirs()).toEqual([partialSpecId]);
  }, TEST_TIMEOUT);

  it.each(['daemon', 'desktop'] as const)('recovers the task committed by the %s without allocating again', async (role) => {
    const committedSpecId = await crash('after-commit', role);
    const result = await restart();
    expect(expectStarted(result)).toMatchObject({ id: committedSpecId, projectId: `daemon:${projectDir}` });
    expect(onlySchedule(result).history[0].detail).toBe('recovered');
    expect(specDirs()).toEqual([committedSpecId]);
  }, TEST_TIMEOUT);

  it('adopts a committed task even when a late restart would skip a missed occurrence', async () => {
    const committedSpecId = await crash('after-commit', 'daemon', 'skip');
    const result = await restart(LATE_NOW);
    // expectStarted also asserts there is no extra skipped_missed record.
    expect(expectStarted(result, LATE_NOW).id).toBe(committedSpecId);
    expect(onlySchedule(result).history[0].detail).toBe('recovered');
    expect(specDirs()).toEqual([committedSpecId]);
  }, TEST_TIMEOUT);

  it('records one missed skip and leaves a partial task inert on a late restart', async () => {
    const partialSpecId = await crash('after-metadata', 'daemon', 'skip');
    const result = await restart(LATE_NOW);
    expect(runnableOccurrence(result)).toHaveLength(0);
    const schedule = onlySchedule(result);
    expect(schedule.history).toEqual([expect.objectContaining({ kind: 'skipped_missed' })]);
    expect(schedule.lastTaskId).toBeUndefined();
    expect(specDirs()).toEqual([partialSpecId]);
  }, TEST_TIMEOUT);

  function expectOnlyCommittedTask(result: HarnessResult, committedSpecId: string) {
    const runnable = runnableOccurrence(result);
    expect(runnable).toHaveLength(1);
    expect(runnable[0]).toMatchObject({ id: committedSpecId, status: 'queue' });
    expect(specDirs()).toEqual([committedSpecId]);
  }

  it('preserves a pause made after the task was committed', async () => {
    const committedSpecId = await crash('after-commit');
    await store.updateSchedule(SCHEDULE_ID, () => ({ enabled: false, nextRunAt: null }));
    const result = await restart();
    const schedule = onlySchedule(result);
    expect(schedule).toMatchObject({ enabled: false, nextRunAt: null, history: [] });
    expect(schedule.lastTaskId).toBeUndefined();
    expectOnlyCommittedTask(result, committedSpecId);
  }, TEST_TIMEOUT);

  it('does not resurrect a schedule deleted after the task was committed', async () => {
    const committedSpecId = await crash('after-commit');
    await store.deleteSchedule(SCHEDULE_ID);
    const result = await restart();
    expect(result.schedules).toEqual([]);
    expectOnlyCommittedTask(result, committedSpecId);
  }, TEST_TIMEOUT);

  it('preserves a cadence change and future nextRunAt set after the task was committed', async () => {
    const committedSpecId = await crash('after-commit');
    const cadence: ScheduleCadence = { kind: 'interval', everyMinutes: 45 };
    const nextRunAt = FIRST_DUE + cadence.everyMinutes * 60_000;
    await store.updateSchedule(SCHEDULE_ID, () => ({ cadence, nextRunAt }));
    const result = await restart();
    const schedule = onlySchedule(result);
    expect(schedule).toMatchObject({ cadence, nextRunAt, history: [] });
    expect(schedule.lastTaskId).toBeUndefined();
    expectOnlyCommittedTask(result, committedSpecId);
  }, TEST_TIMEOUT);
});

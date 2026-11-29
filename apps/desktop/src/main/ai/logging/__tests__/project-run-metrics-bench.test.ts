/**
 * zeenha fork: measure how much work the Delivery Metrics cache saves on period switches.
 * From apps/desktop, opt in with:
 * DELIVERY_METRICS_BENCH=1 npx vitest run --disableConsoleIntercept src/main/ai/logging/__tests__/project-run-metrics-bench.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { type FileHandle, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliveryTimingEvent, SessionMetricsEntry } from '../../../../shared/types/run-metrics';
import { writeFileAtomicSync } from '../../../utils/atomic-file';
import { DELIVERY_TIMING_FILE, deriveDeliveryTiming } from '../delivery-timing';
import {
  buildProjectRunMetrics,
  evictProjectRunMetricsCache,
  getProjectRunMetricsCache,
  loadProjectRunMetricInputs,
  type ProjectTaskRef,
} from '../project-run-metrics';
import { RUN_METRICS_FILE } from '../run-metrics';

const openedHandles: FileHandle[] = [];

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args);
    vi.spyOn(handle, 'readFile');
    openedHandles.push(handle);
    return handle;
  };
  return { ...actual, open: vi.fn(open), readFile: vi.fn(actual.readFile) };
});

vi.mock('../delivery-timing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../delivery-timing')>();
  return { ...actual, deriveDeliveryTiming: vi.fn(actual.deriveDeliveryTiming) };
});

const TASK_COUNT = 500;
const TASK_AGE_RANGE = 100;
const RUNS = 20;
const PERIODS = [30, 7, 90, null] as const;
const NOW = new Date('2026-06-30T12:00:00.000Z');
const DAY_MS = 86_400_000;
const OLD = new Date(Date.now() - 60_000);

function readyAtFor(i: number): number {
  return NOW.getTime() - (1 + (i % TASK_AGE_RANGE)) * DAY_MS;
}

function timingJson(readyAt: number): string {
  const origin = { source: 'desktop', instance: 'bench' } as const;
  const events: DeliveryTimingEvent[] = [
    { at: new Date(readyAt - 3_600_000).toISOString(), status: 'queue', ...origin },
    { at: new Date(readyAt - 1_800_000).toISOString(), status: 'in_progress', ...origin },
    { at: new Date(readyAt).toISOString(), status: 'human_review', reviewReason: 'completed', ...origin },
  ];
  return JSON.stringify({ version: 1, events });
}

function writeTask(root: string, i: number): ProjectTaskRef {
  const specId = `task-${i + 1}`;
  const dir = join(root, specId);
  mkdirSync(dir);

  // Spread completed timelines across the rolling periods, with some older than 90 days.
  const readyAt = readyAtFor(i);
  const updatedAt = new Date(readyAt).toISOString();
  const session: SessionMetricsEntry = {
    agentType: 'coder',
    phase: 'coding',
    model: 'opus',
    startedAt: new Date(readyAt - 1_800_000).toISOString(),
    durationMs: 1_800_000,
    toolTimeMs: 1000,
    outcome: 'completed',
    steps: 1,
    toolCalls: 1,
    tokens: { input: 100, output: 10, cacheRead: 80, cacheCreation: 0 },
    tools: {},
    slowest: [],
  };
  const metricsPath = join(dir, RUN_METRICS_FILE);
  const timingPath = join(dir, DELIVERY_TIMING_FILE);
  writeFileSync(metricsPath, JSON.stringify({ version: 1, sessions: [session] }), 'utf-8');
  utimesSync(metricsPath, OLD, OLD);
  writeFileSync(timingPath, timingJson(readyAt), 'utf-8');
  utimesSync(timingPath, OLD, OLD);
  return { specId, updatedAt, status: i % 4 === 0 ? 'pr_created' : 'done' };
}

function clearReadAndDerivationSpies(): void {
  // Release closed handles and their call history between switches.
  vi.restoreAllMocks();
  openedHandles.length = 0;
  vi.clearAllMocks();
}

function percentile(sortedMs: number[], fraction: number): string {
  return sortedMs[Math.ceil(sortedMs.length * fraction) - 1].toFixed(2);
}

describe.skipIf(!process.env.DELIVERY_METRICS_BENCH)('delivery metrics period-switch benchmark', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'project-run-metrics-bench-'));
    evictProjectRunMetricsCache();
  });

  afterEach(() => {
    clearReadAndDerivationSpies();
    evictProjectRunMetricsCache();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    { mode: 'uncached', reads: 2 * TASK_COUNT, maxDerivations: TASK_COUNT },
    { mode: 'warm-cache idle', reads: 0, maxDerivations: 0 },
    { mode: 'warm-cache one-file-changed', reads: 1, maxDerivations: 1 },
  ])('measures $mode switches', async ({ mode, reads, maxDerivations }) => {
    const tasks = Array.from({ length: TASK_COUNT }, (_, i) => writeTask(root, i));
    const changedTimingPath = join(root, tasks[0].specId, DELIVERY_TIMING_FILE);
    const heapBefore = process.memoryUsage().heapUsed;
    const cache = mode === 'uncached' ? undefined : getProjectRunMetricsCache(root);

    async function buildFor(periodDays: number | null) {
      const inputs = cache
        ? await loadProjectRunMetricInputs(tasks, root, { cache })
        : await loadProjectRunMetricInputs(tasks, root);
      return buildProjectRunMetrics(inputs, { periodDays, now: NOW });
    }

    if (cache) await buildFor(null); // Prime once, outside the timed switches.
    clearReadAndDerivationSpies();
    // Snapshot only: GC and transient allocations can affect the observed delta.
    const heapDelta = cache ? process.memoryUsage().heapUsed - heapBefore : 0;
    const switchTimes: number[] = [];
    let totalReads = 0;
    let totalDerivations = 0;

    for (let run = 0; run < RUNS; run++) {
      if (mode === 'warm-cache one-file-changed') {
        const shiftMs = (run + 1) * 1000;
        writeFileAtomicSync(changedTimingPath, timingJson(readyAtFor(0) + shiftMs));
        // Keep each atomic replacement outside the cache's racy window.
        const mtime = new Date(OLD.getTime() + shiftMs);
        utimesSync(changedTimingPath, mtime, mtime);
      }

      const periodDays = PERIODS[run % PERIODS.length];
      const start = performance.now();
      const report = await buildFor(periodDays);
      switchTimes.push(performance.now() - start);

      const handleReads = openedHandles.reduce((count, handle) => count + vi.mocked(handle.readFile).mock.calls.length, 0);
      const switchReads = vi.mocked(readFile).mock.calls.length + handleReads;
      const switchDerivations = vi.mocked(deriveDeliveryTiming).mock.calls.length;
      totalReads += switchReads;
      totalDerivations += switchDerivations;
      expect(switchReads, `content reads on switch ${run + 1}`).toBe(reads);
      expect(switchDerivations, `derivations on switch ${run + 1}`).toBeLessThanOrEqual(maxDerivations);
      const expectedTasks = periodDays === null ? TASK_COUNT : (TASK_COUNT / TASK_AGE_RANGE) * periodDays;
      expect(report.deliveryTiming.measuredTasks).toBe(expectedTasks);
      clearReadAndDerivationSpies();
    }

    switchTimes.sort((a, b) => a - b);
    console.info(
      `[project-run-metrics-bench] ${mode} tasks=${TASK_COUNT} switches=${RUNS} ` +
        `reads/switch=${totalReads / RUNS} derivations/switch=${totalDerivations / RUNS} ` +
        `heapDelta=${heapDelta}B p50=${percentile(switchTimes, 0.5)}ms p95=${percentile(switchTimes, 0.95)}ms`
    );
  }, 120_000);
});

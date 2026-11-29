/**
 * zeenha fork: the Delivery Metrics input cache must give the same aggregate as
 * the uncached path, re-read only changed files, and never keep a missing,
 * corrupt-then-repaired or replaced file stale.
 */
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import type { DeliveryTimingEvent, SessionMetricsEntry } from '../../../../shared/types/run-metrics';
import { DELIVERY_TIMING_FILE } from '../delivery-timing';
import { MetricsInputCache } from '../metrics-input-cache';
import { buildProjectRunMetrics, loadProjectRunMetricInputs, type ProjectTaskRef } from '../project-run-metrics';
import { RUN_METRICS_FILE } from '../run-metrics';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const readFileSpy = readFile as unknown as Mock;

const NOW = new Date('2026-06-30T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY).toISOString();
// Older than the cache's racy window, so files written by a test are cacheable.
const OLD = new Date(Date.now() - 60 * 60 * 1000);

const session = (over: Partial<SessionMetricsEntry> = {}): SessionMetricsEntry => ({
  agentType: 'coder',
  phase: 'coding',
  model: 'opus',
  startedAt: daysAgo(1),
  durationMs: 1000,
  toolTimeMs: 0,
  outcome: 'completed',
  steps: 1,
  toolCalls: 0,
  tokens: { input: 100, output: 10, cacheRead: 80, cacheCreation: 0 },
  tools: {},
  slowest: [],
  ...over,
});

const event = (at: string, status: string, extra: Partial<DeliveryTimingEvent> = {}): DeliveryTimingEvent => ({
  at,
  status,
  source: 'desktop',
  instance: 'test',
  ...extra,
});

const completeTimeline = (days: number) => [
  event(daysAgo(days + 1), 'queue', { from: 'backlog' }),
  event(daysAgo(days + 0.5), 'in_progress'),
  event(daysAgo(days), 'human_review', { reviewReason: 'completed' }),
];

let root: string;

function writeFile(specId: string, file: string, content: string, mtime = OLD): string {
  const dir = join(root, specId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  writeFileSync(path, content);
  utimesSync(path, mtime, mtime);
  return path;
}

const metricsJson = (sessions: SessionMetricsEntry[]) => JSON.stringify({ version: 1, sessions });
const timingJson = (events: DeliveryTimingEvent[]) => JSON.stringify({ version: 1, events });

const task = (specId: string, status: string, over: Partial<ProjectTaskRef> = {}): ProjectTaskRef => ({
  specId,
  status,
  title: specId,
  updatedAt: daysAgo(1),
  ...over,
});

async function cachedBuild(cache: MetricsInputCache, tasks: ProjectTaskRef[], periodDays: number | null = null) {
  const inputs = await loadProjectRunMetricInputs(tasks, root, { cache });
  return buildProjectRunMetrics(inputs, { periodDays, now: NOW });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'project-run-metrics-cache-'));
  readFileSpy.mockClear();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('cached project run metric inputs', () => {
  it('matches the uncached aggregate for every period, cold and warm', async () => {
    writeFile('a', RUN_METRICS_FILE, metricsJson([session(), session({ agentType: 'qa_reviewer', phase: 'qa' })]));
    writeFile('a', DELIVERY_TIMING_FILE, timingJson(completeTimeline(2)));
    writeFile('b', RUN_METRICS_FILE, metricsJson([session({ startedAt: daysAgo(20), model: 'sonnet' })]));
    writeFile('b', DELIVERY_TIMING_FILE, timingJson(completeTimeline(40)));
    writeFile('c', RUN_METRICS_FILE, '{not json');
    writeFile('c', DELIVERY_TIMING_FILE, '{not json');
    writeFile('d', DELIVERY_TIMING_FILE, timingJson([event(daysAgo(3), 'queue'), event(daysAgo(2), 'in_progress')]));
    writeFile('e', RUN_METRICS_FILE, metricsJson([session({ startedAt: daysAgo(100) })]));
    const tasks = [
      task('a', 'done'),
      task('b', 'pr_created'),
      task('c', 'done'),
      task('d', 'human_review', { reviewReason: 'completed' }),
      task('e', 'error'),
      task('f', 'backlog'),
    ];

    const cache = new MetricsInputCache();
    for (const pass of ['cold', 'warm']) {
      for (const periodDays of [7, 30, 90, null]) {
        const uncached = buildProjectRunMetrics(await loadProjectRunMetricInputs(tasks, root), { periodDays, now: NOW });
        expect(await cachedBuild(cache, tasks, periodDays), `${pass} ${periodDays}`).toEqual(uncached);
      }
    }
  });

  it('does not re-read unchanged files on a warm request, but takes task status fresh', async () => {
    writeFile('a', RUN_METRICS_FILE, metricsJson([session()]));
    writeFile('a', DELIVERY_TIMING_FILE, timingJson(completeTimeline(2)));
    const cache = new MetricsInputCache();

    const first = await cachedBuild(cache, [task('a', 'in_progress')], 30);
    expect(readFileSpy).toHaveBeenCalledTimes(2);
    expect(first.completedTasks).toBe(0);

    readFileSpy.mockClear();
    const second = await cachedBuild(cache, [task('a', 'done')], 7);
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(second.completedTasks).toBe(1);
    expect(second.deliveryTiming.measuredTasks).toBe(1);
    expect(cache.project(root).stats).toEqual({ hits: 2, misses: 2 });
  });

  it('picks up an atomic replacement with the same mtime and size', async () => {
    const path = writeFile('a', RUN_METRICS_FILE, metricsJson([session({ tokens: { input: 100, output: 10, cacheRead: 0, cacheCreation: 0 } })]));
    const cache = new MetricsInputCache();
    expect((await cachedBuild(cache, [task('a', 'done')])).totals.totalTokens).toBe(110);

    const tmp = writeFile('a', 'run_metrics.json.tmp', metricsJson([session({ tokens: { input: 200, output: 20, cacheRead: 0, cacheCreation: 0 } })]));
    renameSync(tmp, path);
    expect((await cachedBuild(cache, [task('a', 'done')])).totals.totalTokens).toBe(220);
  });

  it('picks up a missing file that appears later', async () => {
    const cache = new MetricsInputCache();
    const before = await cachedBuild(cache, [task('a', 'done')]);
    expect(before.excluded.missing).toBe(1);
    expect(before.deliveryTiming.unknown.missing).toBe(1);

    writeFile('a', RUN_METRICS_FILE, metricsJson([session()]));
    writeFile('a', DELIVERY_TIMING_FILE, timingJson(completeTimeline(2)));
    const after = await cachedBuild(cache, [task('a', 'done')]);
    expect(after.included).toBe(1);
    expect(after.deliveryTiming.measuredTasks).toBe(1);
  });

  it('picks up a corrupt file repaired in place', async () => {
    writeFile('a', RUN_METRICS_FILE, '{"sessions": [');
    writeFile('a', DELIVERY_TIMING_FILE, '{"events": [');
    const cache = new MetricsInputCache();
    const before = await cachedBuild(cache, [task('a', 'done')]);
    expect(before.excluded.corrupt).toBe(1);
    expect(before.deliveryTiming.unknown.corrupt).toBe(1);

    const later = new Date(OLD.getTime() + 1000);
    writeFile('a', RUN_METRICS_FILE, metricsJson([session()]), later);
    writeFile('a', DELIVERY_TIMING_FILE, timingJson(completeTimeline(2)), later);
    const after = await cachedBuild(cache, [task('a', 'done')]);
    expect(after.included).toBe(1);
    expect(after.deliveryTiming.measuredTasks).toBe(1);
  });

  it('does not cache a transient read error', async () => {
    writeFile('a', RUN_METRICS_FILE, metricsJson([session()]));
    const cache = new MetricsInputCache();
    readFileSpy.mockRejectedValueOnce(Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
    expect((await cachedBuild(cache, [task('a', 'done')])).excluded.corrupt).toBe(1);
    expect((await cachedBuild(cache, [task('a', 'done')])).included).toBe(1);
  });

  it('does not cache a file modified within the racy window', async () => {
    writeFile('a', RUN_METRICS_FILE, metricsJson([session()]), new Date());
    const cache = new MetricsInputCache();
    await cachedBuild(cache, [task('a', 'done')]);
    readFileSpy.mockClear();
    await cachedBuild(cache, [task('a', 'done')]);
    expect(readFileSpy).toHaveBeenCalledTimes(1);
  });

  it('stays bounded: drops tasks no longer requested and evicts the oldest project', async () => {
    writeFile('a', RUN_METRICS_FILE, metricsJson([session()]));
    writeFile('b', RUN_METRICS_FILE, metricsJson([session()]));
    const cache = new MetricsInputCache(2);
    await cachedBuild(cache, [task('a', 'done'), task('b', 'done')]);
    expect(cache.project(root).size).toBe(2);
    await cachedBuild(cache, [task('a', 'done')]);
    expect(cache.project(root).size).toBe(1);

    cache.project('/other/one');
    cache.project('/other/two');
    expect(cache.has(root)).toBe(false);
    expect(cache.has('/other/two')).toBe(true);
  });
});

/**
 * zeenha fork: the Delivery Metrics input cache must give the same aggregate as
 * the uncached path, re-read only changed files, and never keep a missing,
 * corrupt-then-repaired or replaced file stale.
 */
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, open, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeliveryTimingEvent, SessionMetricsEntry } from '../../../../shared/types/run-metrics';
import { DELIVERY_TIMING_FILE, deriveDeliveryTiming } from '../delivery-timing';
import {
  buildProjectRunMetrics,
  evictProjectRunMetricsCache,
  getProjectRunMetricsCache,
  loadProjectRunMetricInputs,
  MAX_CACHED_PROJECTS,
  type ProjectTaskRef,
} from '../project-run-metrics';
import { RUN_METRICS_FILE } from '../run-metrics';
import { DELIVERY_TIMING_SCENARIOS, FIXTURE_QUEUE_ENTRY } from './delivery-timing-fixtures';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), readFile: vi.fn(actual.readFile) };
});

vi.mock('../delivery-timing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../delivery-timing')>();
  return { ...actual, deriveDeliveryTiming: vi.fn(actual.deriveDeliveryTiming) };
});

const openSpy = vi.mocked(open);
const readFileSpy = vi.mocked(readFile);
const deriveSpy = vi.mocked(deriveDeliveryTiming);

const NOW = new Date(FIXTURE_QUEUE_ENTRY);
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(FIXTURE_QUEUE_ENTRY - n * DAY).toISOString();
// Older than the cache's racy window, so files written by a test are cacheable.
const OLD = new Date(Date.now() - 60_000);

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

function replaceFile(specId: string, file: string, content: string, mtime = OLD): void {
  const target = join(root, specId, file);
  renameSync(writeFile(specId, `${file}.tmp`, content, mtime), target);
  utimesSync(target, mtime, mtime);
}

function writeCompleteTask(specId: string, days: number): ProjectTaskRef {
  writeFile(specId, RUN_METRICS_FILE, metricsJson([session({ startedAt: daysAgo(days) })]));
  writeFile(specId, DELIVERY_TIMING_FILE, timingJson(completeTimeline(days)));
  return task(specId, 'done');
}

function loadCached(tasks: ProjectTaskRef[], concurrency?: number) {
  return loadProjectRunMetricInputs(tasks, root, { cache: getProjectRunMetricsCache(root), concurrency });
}

async function cachedBuild(tasks: ProjectTaskRef[], periodDays: number | null = null) {
  return buildProjectRunMetrics(await loadCached(tasks), { periodDays, now: NOW });
}

function contentReads(): number {
  const handleReads = openedHandles.reduce((n, handle) => n + vi.mocked(handle.readFile).mock.calls.length, 0);
  return readFileSpy.mock.calls.length + handleReads;
}

function expectAllHandlesClosed(): void {
  for (const handle of openedHandles) expect(handle.close).toHaveBeenCalledTimes(1);
}

const openedHandles: FileHandle[] = [];
let openTracked: typeof open;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'project-run-metrics-cache-'));
  evictProjectRunMetricsCache();
  vi.clearAllMocks();
  openedHandles.length = 0;
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  openTracked = async (...args) => {
    const handle = await actual.open(...args);
    vi.spyOn(handle, 'readFile');
    vi.spyOn(handle, 'close');
    openedHandles.push(handle);
    return handle;
  };
  openSpy.mockReset().mockImplementation(openTracked);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function mixedFixture(): ProjectTaskRef[] {
  const bases = [3, 20, 60, 2, 200, 4];
  const statuses = ['done', 'pr_created', 'human_review', 'human_review', 'error', 'done'];
  const tasks = DELIVERY_TIMING_SCENARIOS.map(({ steps }, i) => {
    const specId = `scenario-${i}`;
    const age = bases[i];
    const base = FIXTURE_QUEUE_ENTRY - age * DAY;
    const events = steps.map(({ afterMs, status, ...extra }) =>
      event(new Date(base + afterMs).toISOString(), status, extra)
    );
    writeFile(specId, DELIVERY_TIMING_FILE, timingJson(events));
    if (i === 0) {
      writeFile(
        specId,
        RUN_METRICS_FILE,
        metricsJson([session(), session({ agentType: 'qa_reviewer', phase: 'qa' })])
      );
    } else if (i % 2 === 0) {
      writeFile(specId, RUN_METRICS_FILE, metricsJson([session({ startedAt: daysAgo(age), model: 'sonnet' })]));
    }
    const status = statuses[i];
    return task(specId, status, {
      updatedAt: daysAgo(age),
      ...(status === 'human_review' ? { reviewReason: 'completed' } : {}),
    });
  });
  writeFile('no-start', DELIVERY_TIMING_FILE, timingJson([event(daysAgo(2), 'backlog'), event(daysAgo(1), 'done')]));
  writeFile('corrupt', RUN_METRICS_FILE, '{not json');
  writeFile('corrupt', DELIVERY_TIMING_FILE, '{not json');
  return [
    ...tasks,
    task('no-start', 'done'),
    task('corrupt', 'done'),
    task('missing', 'done'),
    task('backlog', 'backlog'),
    task('active', 'in_progress'),
  ];
}

describe('cached project run metric inputs', () => {
  it.each([
    { periodDays: 7, measured: 1 },
    { periodDays: 30, measured: 2 },
    { periodDays: 90, measured: 3 },
    { periodDays: null, measured: 4 },
  ])('matches the uncached aggregate for period $periodDays, cold and warm', async ({ periodDays, measured }) => {
    const tasks = mixedFixture();
    const uncached = buildProjectRunMetrics(await loadProjectRunMetricInputs(tasks, root), {
      periodDays,
      now: NOW,
    });
    const cold = await cachedBuild(tasks, periodDays);
    const warm = await cachedBuild(tasks, periodDays);
    expect(uncached.deliveryTiming.measuredTasks).toBe(measured);
    expect(uncached.deliveryTiming.unknown).toEqual({ missing: 1, corrupt: 1, incomplete: 3 });
    expect(cold).toEqual(uncached);
    expect(warm).toEqual(uncached);
  });

  it('revalidates both files per task but skips all content reads and derivations when warm', async () => {
    const tasks = [writeCompleteTask('a', 2), writeCompleteTask('b', 3), writeCompleteTask('c', 4)];
    const cache = getProjectRunMetricsCache(root);
    const cold = await loadCached(tasks);
    expect(cache.stats).toEqual({ hits: 0, misses: 2 * tasks.length });
    expect(contentReads()).toBe(2 * tasks.length);
    expect(deriveSpy).toHaveBeenCalledTimes(tasks.length);
    for (const input of cold) {
      expect(input.delivery?.state).toBe('complete');
      expect(input).not.toHaveProperty('timing');
    }

    vi.clearAllMocks();
    expect(await loadCached(tasks)).toEqual(cold);
    expect(openSpy).toHaveBeenCalledTimes(2 * tasks.length);
    expect(cache.stats).toEqual({ hits: 2 * tasks.length, misses: 2 * tasks.length });
    expect(contentReads()).toBe(0);
    expect(deriveSpy).not.toHaveBeenCalled();
  });

  it('only re-reads and derives the timeline that changed', async () => {
    const tasks = [writeCompleteTask('a', 2), writeCompleteTask('b', 3)];
    const cache = getProjectRunMetricsCache(root);
    const before = await loadCached(tasks);
    expect(cache.stats).toEqual({ hits: 0, misses: 4 });
    vi.clearAllMocks();

    replaceFile('b', DELIVERY_TIMING_FILE, timingJson(completeTimeline(4)), new Date(OLD.getTime() + 1000));
    const [a, b] = await loadCached(tasks);
    expect(a).toEqual(before[0]);
    expect(b.delivery).toMatchObject({ state: 'complete', reviewReadyAt: daysAgo(4) });
    expect(cache.stats).toEqual({ hits: 3, misses: 5 });
    expect(contentReads()).toBe(1);
    expect(deriveSpy).toHaveBeenCalledTimes(1);
  });

  it('recomputes the period cutoff and applies current task refs without rereading files', async () => {
    const recent = { ...writeCompleteTask('recent', 2), status: 'in_progress' };
    const older = writeCompleteTask('older', 15);
    const noFiles = task('no-files', 'done', { updatedAt: daysAgo(15) });
    const tasks = [recent, older, noFiles];
    const first = await cachedBuild(tasks, 30);
    expect(first.completedTasks).toBe(1);
    expect(first.deliveryTiming.measuredTasks).toBe(2);

    const sevenDays = await cachedBuild(tasks, 7);
    const uncached = buildProjectRunMetrics(await loadProjectRunMetricInputs(tasks, root), {
      periodDays: 7,
      now: NOW,
    });
    expect(sevenDays).toEqual(uncached);
    expect(sevenDays.completedTasks).toBe(0);
    expect(sevenDays.deliveryTiming.measuredTasks).toBe(1);
    expect(sevenDays.deliveryTiming.unknown.missing).toBe(0);

    vi.clearAllMocks();
    const updated = await cachedBuild(
      [{ ...recent, status: 'done' }, older, { ...noFiles, updatedAt: daysAgo(1) }],
      7
    );
    expect(updated.completedTasks).toBe(1);
    expect(updated.deliveryTiming.measuredTasks).toBe(1);
    expect(updated.deliveryTiming.unknown.missing).toBe(1);
    expect(contentReads()).toBe(0);
    expect(deriveSpy).not.toHaveBeenCalled();
  });

  it('reads newly created files and drops cached entries when files are deleted', async () => {
    const tasks = [task('a', 'done')];
    const cache = getProjectRunMetricsCache(root);
    const missing = { metrics: { state: 'missing' }, delivery: { state: 'missing' } };
    expect(await loadCached(tasks)).toMatchObject([missing]);
    expect(cache.size).toBe(0);

    writeCompleteTask('a', 2);
    expect(await loadCached(tasks)).toMatchObject([{ metrics: { state: 'ok' }, delivery: { state: 'complete' } }]);
    expect(cache.size).toBe(2);

    unlinkSync(join(root, 'a', RUN_METRICS_FILE));
    unlinkSync(join(root, 'a', DELIVERY_TIMING_FILE));
    expect(await loadCached(tasks)).toMatchObject([missing]);
    expect(cache.size).toBe(0);
  });

  it('re-reads corrupt files that are repaired and valid files that become corrupt', async () => {
    const tasks = [task('a', 'done')];
    const corrupt = { metrics: { state: 'corrupt' }, delivery: { state: 'corrupt' } };
    writeFile('a', RUN_METRICS_FILE, '{"sessions": [');
    writeFile('a', DELIVERY_TIMING_FILE, '{"events": [');
    expect(await loadCached(tasks)).toMatchObject([corrupt]);
    vi.clearAllMocks();
    expect(await loadCached(tasks)).toMatchObject([corrupt]);
    expect(contentReads()).toBe(0);

    const later = new Date(OLD.getTime() + 1000);
    writeFile('a', RUN_METRICS_FILE, metricsJson([session()]), later);
    writeFile('a', DELIVERY_TIMING_FILE, timingJson(completeTimeline(2)), later);
    expect(await loadCached(tasks)).toMatchObject([{ metrics: { state: 'ok' }, delivery: { state: 'complete' } }]);

    writeFile('a', RUN_METRICS_FILE, '{"sessions": [');
    writeFile('a', DELIVERY_TIMING_FILE, '{"events": [');
    expect(await loadCached(tasks)).toMatchObject([corrupt]);
  });

  it('picks up an atomic replacement with the same mtime and size', async () => {
    const tasks = [task('a', 'done')];
    const metrics = (input: number) =>
      metricsJson([session({ tokens: { input, output: 10, cacheRead: 0, cacheCreation: 0 } })]);
    const path = writeFile('a', RUN_METRICS_FILE, metrics(100));
    const before = statSync(path);
    expect((await cachedBuild(tasks)).totals.totalTokens).toBe(110);

    replaceFile('a', RUN_METRICS_FILE, metrics(210));
    const after = statSync(path);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).not.toBe(before.ino);
    expect((await cachedBuild(tasks)).totals.totalTokens).toBe(220);
  });

  it.each(['open', 'readFile', 'directory'])('returns corrupt for a %s fault and retries next request', async (fault) => {
    const tasks = [task('a', 'done')];
    const path = writeFile('a', RUN_METRICS_FILE, metricsJson([session()]));
    if (fault === 'open') {
      openSpy.mockRejectedValueOnce(Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
    } else if (fault === 'readFile') {
      openSpy.mockImplementationOnce(async (...args) => {
        const handle = await openTracked(...args);
        vi.mocked(handle.readFile).mockRejectedValueOnce(
          Object.assign(new Error('access denied'), { code: 'EACCES' })
        );
        return handle;
      });
    } else {
      unlinkSync(path);
      mkdirSync(path);
    }

    expect(await loadCached(tasks)).toMatchObject([{ metrics: { state: 'corrupt' }, delivery: { state: 'missing' } }]);
    expect(getProjectRunMetricsCache(root).size).toBe(0);
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(openedHandles).toHaveLength(fault === 'open' ? 0 : 1); // No handle for missing timing or failed open.
    expectAllHandlesClosed();

    if (fault === 'directory') {
      rmSync(path, { recursive: true });
      writeFile('a', RUN_METRICS_FILE, metricsJson([session()]));
    }
    expect(await loadCached(tasks)).toMatchObject([{ metrics: { state: 'ok' }, delivery: { state: 'missing' } }]);
    expect(getProjectRunMetricsCache(root).size).toBe(1);
    expect(openedHandles).toHaveLength(fault === 'open' ? 1 : 2);
    expectAllHandlesClosed();
  });

  it('prunes both cached files of tasks no longer requested', async () => {
    const a = writeCompleteTask('a', 1);
    const b = writeCompleteTask('b', 2);
    const cache = getProjectRunMetricsCache(root);
    await loadCached([a, b]);
    expect(cache.size).toBe(4);
    await loadCached([a]);
    expect(cache.size).toBe(2);
    expect(cache.stats).toEqual({ hits: 2, misses: 4 });
    await loadCached([a, b]);
    expect(cache.stats).toEqual({ hits: 4, misses: 6 });
  });

  it('evicts the least recently used project, not the one most recently touched', () => {
    expect(MAX_CACHED_PROJECTS).toBe(4);
    const recent = getProjectRunMetricsCache(root);
    const other = Array.from({ length: MAX_CACHED_PROJECTS }, (_, i) => join(root, `project-${i}`));
    const oldest = getProjectRunMetricsCache(other[0]);
    getProjectRunMetricsCache(other[1]);
    getProjectRunMetricsCache(other[2]);
    expect(getProjectRunMetricsCache(root)).toBe(recent);
    getProjectRunMetricsCache(other[3]);
    expect(getProjectRunMetricsCache(root)).toBe(recent);
    expect(getProjectRunMetricsCache(other[0])).not.toBe(oldest);

    evictProjectRunMetricsCache(root);
    expect(getProjectRunMetricsCache(root)).not.toBe(recent);
  });

  it('yields to the event loop before starting the next batch', async () => {
    const concurrency = 8;
    const tasks = Array.from({ length: concurrency + 2 }, (_, i) => writeCompleteTask(`task-${i}`, 1));
    let closed = 0;
    let opensAtYield: number | undefined;
    openSpy.mockImplementation(async (...args) => {
      const handle = await openTracked(...args);
      const close = handle.close.bind(handle);
      vi.mocked(handle.close).mockImplementationOnce(async () => {
        await close();
        closed++;
        if (closed === 2 * concurrency) {
          setImmediate(() => {
            opensAtYield = openSpy.mock.calls.length;
          });
        }
      });
      return handle;
    });

    const pending = loadCached(tasks, concurrency);
    expect(openSpy).toHaveBeenCalledTimes(concurrency);
    expect(await pending).toHaveLength(tasks.length);
    expect(opensAtYield).toBe(2 * concurrency);
    expect(closed).toBe(2 * tasks.length);
  });
});

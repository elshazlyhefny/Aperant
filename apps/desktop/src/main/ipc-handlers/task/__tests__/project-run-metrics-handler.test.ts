/**
 * Tests for the PROJECT_RUN_METRICS_GET IPC handler.
 * Uses a real temp directory for run_metrics.json files.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { ipcMain } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IPC_CHANNELS } from '../../../../shared/constants';
import type { DeliveryTimingEvent, ProjectRunMetrics } from '../../../../shared/types/run-metrics';
import { writeFileAtomicSync } from '../../../utils/atomic-file';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: vi.fn()
}));

vi.mock('../../../project-store', () => ({
  projectStore: { getProject: vi.fn(), getTasks: vi.fn() }
}));

vi.mock('../../../utils/path-helpers', () => ({
  ensureAbsolutePath: vi.fn((p: string) => {
    const pathMod = require('path');
    return pathMod.isAbsolute(p) ? p : pathMod.resolve(p);
  })
}));

describe('PROJECT_RUN_METRICS_GET handler', () => {
  let handler: Function;
  let tmpRoot: string;
  let specsDir: string;

  const entry = (overrides: Record<string, unknown> = {}) => ({
    sessionId: 's1',
    agentType: 'coder',
    phase: 'coding',
    outcome: 'completed',
    startedAt: new Date().toISOString(),
    durationMs: 1000,
    steps: 2,
    toolCalls: 3,
    model: 'claude-x',
    tokens: { input: 10, output: 5, cacheRead: 0, cacheCreation: 0 },
    tools: {},
    slowest: [],
    ...overrides
  });

  const task = (specId: string, status: string, extra: Record<string, unknown> = {}) => ({
    specId,
    status,
    title: specId,
    updatedAt: new Date(),
    ...extra
  });

  const writeMetrics = (specId: string, content: string) => {
    const dir = path.join(specsDir, specId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'run_metrics.json'), content);
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'project-run-metrics-handler-'));
    specsDir = path.join(tmpRoot, '.auto-claude', 'specs');
    const handlers: Record<string, Function> = {};
    (ipcMain.handle as Mock).mockImplementation((channel: string, h: Function) => {
      handlers[channel] = h;
    });
    const { registerProjectRunMetricsHandlers } = await import('../project-run-metrics-handlers');
    registerProjectRunMetricsHandlers();
    handler = handlers[IPC_CHANNELS.PROJECT_RUN_METRICS_GET];
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function mockProject(tasks: unknown[]) {
    const { projectStore } = await import('../../../project-store');
    (projectStore.getProject as Mock).mockReturnValue({
      id: 'p1',
      path: tmpRoot,
      autoBuildPath: '.auto-claude'
    });
    (projectStore.getTasks as Mock).mockReturnValue(tasks);
  }

  it('registers the handler', () => {
    expect(handler).toBeTypeOf('function');
  });

  it('aggregates completed, error, in-progress and corrupt tasks', async () => {
    writeMetrics('001-done', JSON.stringify({ sessions: [entry()] }));
    writeMetrics('002-err', JSON.stringify({ sessions: [entry({ outcome: 'error' })] }));
    writeMetrics('003-wip', JSON.stringify({ sessions: [entry()] }));
    writeMetrics('004-bad', '{not json');
    writeMetrics('005-archived', JSON.stringify({ sessions: [entry()] }));
    await mockProject([
      task('001-done', 'done'),
      task('002-err', 'human_review'),
      task('003-wip', 'in_progress'),
      task('004-bad', 'done'),
      task('005-archived', 'done', { metadata: { archivedAt: '2024-01-01' } })
    ]);

    const result = await handler({}, 'p1', { periodDays: null });
    expect(result.success).toBe(true);
    expect(result.data.taskCount).toBe(4);
    expect(result.data.excluded.corrupt).toBe(1);
    expect(result.data.completedTasks).toBe(1);
    expect(result.data.totals.sessions).toBe(3);
  });

  it('only counts completed human reviews as eligible for delivery timing', async () => {
    await mockProject([
      task('001-ready', 'human_review', { reviewReason: 'completed' }),
      task('002-paused', 'human_review', { reviewReason: 'account_required' }),
      task('003-archived', 'done', { metadata: { archivedAt: '2024-01-01' } })
    ]);

    const result = await handler({}, 'p1', { periodDays: null });
    expect(result.success).toBe(true);
    expect(result.data.deliveryTiming).toMatchObject({
      eligibleTasks: 1,
      measuredTasks: 0,
      coverage: 0,
      unknown: { missing: 1, corrupt: 0, incomplete: 0 }
    });
  });

  it('rejects an invalid period', async () => {
    await mockProject([]);
    for (const periodDays of [0, -1, 1.5, 4000, Number.NaN, Infinity, '7']) {
      const result = await handler({}, 'p1', { periodDays });
      expect(result.success).toBe(false);
    }
  });

  it('rejects a non-string project id', async () => {
    const result = await handler({}, 42, { periodDays: 7 });
    expect(result.success).toBe(false);
  });

  it('fails for an unknown project', async () => {
    const { projectStore } = await import('../../../project-store');
    (projectStore.getProject as Mock).mockReturnValue(undefined);
    const result = await handler({}, 'nope', { periodDays: 7 });
    expect(result).toEqual({ success: false, error: 'Project not found' });
  });

  it('returns zeroed data for a project with no tasks', async () => {
    await mockProject([]);
    const result = await handler({}, 'p1', { periodDays: 30 });
    expect(result.success).toBe(true);
    expect(result.data.taskCount).toBe(0);
    expect(result.data.totals.sessions).toBe(0);
    expect(result.data.totals.totalTokens).toBe(0);
  });

  // zeenha fork: exercise cache reuse and revalidation through the real IPC handler.
  describe('cached delivery metrics', () => {
    const DAY_MS = 86_400_000;
    let oldMtime: Date;

    beforeEach(() => {
      // Real file mtimes must be outside the cache's racy window.
      oldMtime = new Date(Date.now() - 60_000);
    });

    function writeTiming(specId: string, reviewReadyAt: Date, mtime: Date, complete: boolean) {
      const event = (offsetMs: number, status: string): DeliveryTimingEvent => ({
        at: new Date(reviewReadyAt.getTime() + offsetMs).toISOString(),
        status,
        source: 'daemon',
        instance: 'test-daemon',
      });
      const events = [event(-120_000, 'queue'), event(-60_000, 'in_progress')];
      if (complete) events.push({ ...event(0, 'human_review'), reviewReason: 'completed' });
      const file = path.join(specsDir, specId, 'delivery_timing.json');
      writeFileAtomicSync(file, JSON.stringify({ version: 1, events }));
      fs.utimesSync(file, mtime, mtime);
    }

    function writeCacheableTask(specId: string, daysOld: number, complete = true) {
      const updatedAt = new Date(Date.now() - daysOld * DAY_MS);
      writeMetrics(specId, JSON.stringify({ sessions: [entry({ startedAt: updatedAt.toISOString() })] }));
      const file = path.join(specsDir, specId, 'run_metrics.json');
      fs.utimesSync(file, oldMtime, oldMtime);
      writeTiming(specId, updatedAt, oldMtime, complete);
      return { ...task(specId, 'done'), updatedAt };
    }

    it('reflects atomic headless writes to both files between requests', async () => {
      const { getProjectRunMetricsCache } = await import('../../../ai/logging/project-run-metrics');
      const done = writeCacheableTask('001-done', 1, false);
      await mockProject([done]);

      const before = await handler({}, 'p1', { periodDays: 30 });
      expect(before.success).toBe(true);
      expect(before.data.totals.totalTokens).toBe(15);
      expect(before.data.deliveryTiming).toMatchObject({ measuredTasks: 0, unknown: { incomplete: 1 } });
      const cache = getProjectRunMetricsCache(specsDir);
      expect(cache.size).toBe(2);

      const newMtime = new Date(oldMtime.getTime() + 1_000);
      writeTiming(done.specId, done.updatedAt, newMtime, true);
      const metricsFile = path.join(specsDir, done.specId, 'run_metrics.json');
      const tempFile = `${metricsFile}.tmp`;
      const tokens = { input: 40, output: 5, cacheRead: 0, cacheCreation: 0 };
      fs.writeFileSync(
        tempFile,
        JSON.stringify({ sessions: [entry({ startedAt: done.updatedAt.toISOString(), tokens })] })
      );
      fs.utimesSync(tempFile, newMtime, newMtime);
      fs.renameSync(tempFile, metricsFile);
      fs.utimesSync(metricsFile, newMtime, newMtime);

      const after = await handler({}, 'p1', { periodDays: 30 });
      expect(after.success).toBe(true);
      expect(after.data.totals.totalTokens).toBe(45);
      expect(after.data.deliveryTiming).toMatchObject({
        measuredTasks: 1,
        unknown: { incomplete: 0 },
        queueToReviewReady: { samples: 1, medianMs: 120_000 },
      });
      expect(cache.stats).toEqual({ hits: 0, misses: 4 });
    });

    it('reuses cached inputs but recomputes the report when switching from 30 to 7 days', async () => {
      const { buildProjectRunMetrics, getProjectRunMetricsCache, loadProjectRunMetricInputs } =
        await import('../../../ai/logging/project-run-metrics');
      const tasks = [writeCacheableTask('001-recent', 1), writeCacheableTask('002-older', 15)];
      await mockProject(tasks);

      const first = await handler({}, 'p1', { periodDays: 30 });
      expect(first.success).toBe(true);
      expect(first.data.taskCount).toBe(2);
      expect(first.data.deliveryTiming.measuredTasks).toBe(2);
      const cache = getProjectRunMetricsCache(specsDir);
      expect(cache.stats).toEqual({ hits: 0, misses: 4 });

      const warm = await handler({}, 'p1', { periodDays: 7 });
      expect(warm.success).toBe(true);
      expect(warm.data.taskCount).toBe(1);
      expect(warm.data.deliveryTiming.measuredTasks).toBe(1);
      expect(cache.stats).toEqual({ hits: 4, misses: 4 });

      const uncached = buildProjectRunMetrics(await loadProjectRunMetricInputs(tasks, specsDir), {
        periodDays: 7,
      });
      const withoutGeneratedAt = ({ generatedAt: _generatedAt, ...report }: ProjectRunMetrics) => report;
      expect(withoutGeneratedAt(warm.data)).toEqual(withoutGeneratedAt(uncached));
    });
  });
});

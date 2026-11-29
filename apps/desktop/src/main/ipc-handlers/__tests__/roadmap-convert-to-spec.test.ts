// zeenha fork: exercise roadmap replay and recovery with real spec files and locks.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_BUILD_PATHS, getSpecsDir, IPC_CHANNELS } from '../../../shared/constants';
import type { IPCResult, Task, TaskMetadata } from '../../../shared/types';
import { writeFileWithRetry } from '../../utils/atomic-file';
import { findExistingRoadmapSpec, registerRoadmapHandlers } from '../roadmap-handlers';

const { handlers, getProject, getTasks, invalidateTasksCache } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  getProject: vi.fn(),
  getTasks: vi.fn<() => Task[]>(() => []),
  invalidateTasksCache: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, handler);
    },
    on: vi.fn(),
  },
}));
vi.mock('../../settings-utils', () => ({ readSettingsFile: () => undefined }));
vi.mock('../../project-store', () => ({ projectStore: { getProject, getTasks, invalidateTasksCache } }));
vi.mock('../../utils/atomic-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/atomic-file')>();
  return { ...actual, writeFileWithRetry: vi.fn(actual.writeFileWithRetry) };
});

const projectId = 'p1';
const featureId = 'feature-1';
const autoBuildPath = '.auto-claude';
const specId = '001-existing';
const metadataFile = 'task_metadata.json';
const planFile = AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN;
const roadmapMetadata = { sourceType: 'roadmap', featureId } satisfies TaskMetadata;
const persistedSubtask = {
  id: 'subtask-1',
  title: 'First step',
  description: 'Existing implementation work',
  status: 'completed',
};
const plan = {
  feature: 'Edited title',
  description: 'Edited description',
  status: 'in_progress',
  phases: [{ name: 'Implementation', subtasks: [persistedSubtask] }],
};
const mockWrite = vi.mocked(writeFileWithRetry);

let projectDir: string;
let specsDir: string;
let roadmapPath: string;

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf-8');
}

function seedRoadmap(feature: Record<string, unknown> = {}) {
  writeJson(roadmapPath, {
    metadata: { updated_at: '2026-01-01T00:00:00.000Z' },
    features: [{
      id: featureId,
      title: 'Add saved filters',
      description: 'Allow users to save filters for later reuse.',
      status: 'under_review',
      ...feature,
    }],
  });
}

function savedFeature() {
  return JSON.parse(readFileSync(roadmapPath, 'utf-8')).features[0];
}

function seedSpec(id: string, metadata: TaskMetadata | null = roadmapMetadata) {
  const dir = path.join(specsDir, id);
  mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, planFile), plan);
  if (metadata) writeJson(path.join(dir, metadataFile), metadata);
  return dir;
}

function snapshotFile(file: string) {
  return { bytes: readFileSync(file), mtimeMs: statSync(file).mtimeMs };
}

function snapshotSpec(dir: string) {
  return readdirSync(dir).sort().map(name => ({ name, ...snapshotFile(path.join(dir, name)) }));
}

function convert(id = featureId): Promise<IPCResult<Task>> {
  const handler = handlers.get(IPC_CHANNELS.ROADMAP_CONVERT_TO_SPEC);
  if (!handler) throw new Error('ROADMAP_CONVERT_TO_SPEC handler is not registered');
  return handler({}, projectId, id) as Promise<IPCResult<Task>>;
}

function convertedTask(result: IPCResult<Task>): Task {
  if (!result.success || !result.data) throw new Error(result.error ?? 'Conversion did not return a task');
  return result.data;
}

function failNextWrite(filename: string, error: string, beforeFailure: (file: string) => void = () => undefined) {
  const realWrite = mockWrite.getMockImplementation();
  if (!realWrite) throw new Error('Missing atomic write implementation');
  const intercept: typeof writeFileWithRetry = async (...args) => {
    if (path.basename(args[0]) === filename) {
      beforeFailure(args[0]);
      throw new Error(error);
    }
    // Pass non-target writes through and keep the one-shot failure armed.
    mockWrite.mockImplementationOnce(intercept);
    return realWrite(...args);
  };
  mockWrite.mockImplementationOnce(intercept);
}

beforeEach(() => {
  handlers.clear();
  getProject.mockReset();
  getTasks.mockReset();
  invalidateTasksCache.mockReset();
  mockWrite.mockReset();
  projectDir = mkdtempSync(path.join(tmpdir(), 'roadmap-convert-'));
  specsDir = path.join(projectDir, getSpecsDir(autoBuildPath));
  const roadmapDir = path.join(projectDir, AUTO_BUILD_PATHS.ROADMAP_DIR);
  roadmapPath = path.join(roadmapDir, AUTO_BUILD_PATHS.ROADMAP_FILE);
  mkdirSync(roadmapDir, { recursive: true });
  seedRoadmap();
  getProject.mockReturnValue({ id: projectId, name: 'Test project', path: projectDir, autoBuildPath });
  registerRoadmapHandlers({ on: vi.fn() } as never, () => null);
});

afterEach(() => rmSync(projectDir, { recursive: true, force: true }));

describe('ROADMAP_CONVERT_TO_SPEC', () => {
  it('returns one spec for concurrent conversions and does not rewrite anything on replay', async () => {
    const [first, second] = (await Promise.all([convert(), convert()])).map(convertedTask);
    expect(first.specId).toBe('001-add-saved-filters');
    expect(second.specId).toBe(first.specId);
    expect(readdirSync(specsDir)).toEqual([first.specId]);
    expect(savedFeature()).toMatchObject({ linked_spec_id: first.specId, status: 'planned' });

    const dir = path.join(specsDir, first.specId);
    const specBefore = snapshotSpec(dir);
    const roadmapBefore = snapshotFile(roadmapPath);
    mockWrite.mockClear();

    expect(convertedTask(await convert()).specId).toBe(first.specId);
    expect(readdirSync(specsDir)).toEqual([first.specId]);
    expect(snapshotSpec(dir)).toEqual(specBefore);
    expect(snapshotFile(roadmapPath)).toEqual(roadmapBefore);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('keeps the committed spec when the roadmap write fails and reconnects it on retry', async () => {
    const roadmapBefore = snapshotFile(roadmapPath);
    failNextWrite(AUTO_BUILD_PATHS.ROADMAP_FILE, 'Roadmap write failed');

    expect(await convert()).toEqual({ success: false, error: 'Roadmap write failed' });
    expect(snapshotFile(roadmapPath)).toEqual(roadmapBefore);
    const ids = readdirSync(specsDir);
    expect(ids).toHaveLength(1);
    const [originalId] = ids;
    const dir = path.join(specsDir, originalId);
    expect(JSON.parse(readFileSync(path.join(dir, metadataFile), 'utf-8'))).toMatchObject(roadmapMetadata);
    const specBefore = snapshotSpec(dir);

    expect(convertedTask(await convert()).specId).toBe(originalId);
    expect(readdirSync(specsDir)).toEqual([originalId]);
    expect(savedFeature()).toMatchObject({ linked_spec_id: originalId, status: 'planned' });
    expect(snapshotSpec(dir)).toEqual(specBefore);
  });

  const staleLinks = [
    { reason: 'missing spec directory', metadata: undefined },
    { reason: 'metadata for another feature', metadata: { sourceType: 'roadmap', featureId: 'other' } },
    { reason: 'non-roadmap metadata', metadata: { sourceType: 'manual', featureId } },
  ] satisfies Array<{ reason: string; metadata?: TaskMetadata }>;

  it.each(staleLinks)('repairs a stale link ($reason) when matching metadata exists', async ({ metadata }) => {
    const staleId = '001-stale';
    const matchedId = '002-recovered';
    seedRoadmap({ linked_spec_id: staleId, linkedSpecId: staleId });
    const staleDir = metadata ? seedSpec(staleId, metadata) : undefined;
    const staleBefore = staleDir && snapshotSpec(staleDir);
    seedSpec(matchedId);

    expect(convertedTask(await convert()).specId).toBe(matchedId);
    expect(savedFeature()).toMatchObject({ linked_spec_id: matchedId, linkedSpecId: matchedId });
    expect(readdirSync(specsDir).sort()).toEqual(staleDir ? [staleId, matchedId] : [matchedId]);
    if (staleDir) expect(snapshotSpec(staleDir)).toEqual(staleBefore);
  });

  it.each(staleLinks)('allocates after a stale link ($reason) when there is no match', async ({ metadata }) => {
    const staleId = '001-stale';
    seedRoadmap({ linked_spec_id: staleId });
    if (metadata) seedSpec(staleId, metadata);

    const task = convertedTask(await convert());
    expect(task.specId).not.toBe(staleId);
    expect(savedFeature()).toMatchObject({ linked_spec_id: task.specId, status: 'planned' });
    expect(readdirSync(specsDir).sort()).toEqual(metadata ? [staleId, task.specId] : [task.specId]);
  });

  it.each([
    { status: 'in_progress', expected: 'in_progress' },
    { status: 'done', expected: 'done', outcome: { task_outcome: 'archived', previous_status: 'in_progress' } },
    { status: 'under_review', expected: 'planned' },
  ])('repairs a missing link on a $status feature without changing the task plan', async ({ status, expected, outcome }) => {
    seedRoadmap({ status, ...outcome });
    const planPath = path.join(seedSpec(specId), planFile);
    const before = snapshotFile(planPath);

    expect(convertedTask(await convert()).specId).toBe(specId);
    expect(savedFeature()).toMatchObject({ linked_spec_id: specId, status: expected, ...outcome });
    expect(snapshotFile(planPath)).toEqual(before);
  });

  it.each([true, false])('leaves an incomplete spec untouched (linked: %s) and allocates a new one', async (linked) => {
    const incompleteDir = seedSpec(specId, null);
    const before = snapshotSpec(incompleteDir);
    if (linked) seedRoadmap({ linked_spec_id: specId });

    const task = convertedTask(await convert());
    expect(task.specId).toBe('002-add-saved-filters');
    expect(readdirSync(specsDir).sort()).toEqual([specId, task.specId]);
    expect(savedFeature()).toMatchObject({ linked_spec_id: task.specId, status: 'planned' });
    expect(snapshotSpec(incompleteDir)).toEqual(before);
  });

  it('removes an allocation when writing requirements fails before metadata is committed', async () => {
    const roadmapBefore = snapshotFile(roadmapPath);
    failNextWrite(AUTO_BUILD_PATHS.REQUIREMENTS, 'Requirements write failed', (file) => {
      expect(readdirSync(path.dirname(file))).toEqual([planFile]);
    });

    expect(await convert()).toEqual({ success: false, error: 'Requirements write failed' });
    expect(readdirSync(specsDir)).toEqual([]);
    expect(snapshotFile(roadmapPath)).toEqual(roadmapBefore);
  });

  it('reports an unknown feature without allocating', async () => {
    expect(await convert('unknown')).toEqual({ success: false, error: 'Feature not found' });
    expect(existsSync(specsDir)).toBe(false);
  });

  it('reports a missing roadmap without allocating', async () => {
    rmSync(roadmapPath);
    expect(await convert()).toEqual({ success: false, error: 'Roadmap not found' });
    expect(existsSync(specsDir)).toBe(false);
  });

  it('invalidates the cache before returning the matching task from projectStore', async () => {
    seedRoadmap({ linked_spec_id: specId });
    seedSpec(specId);
    const task: Task = {
      id: 'loaded-task',
      specId,
      projectId,
      title: 'Loaded by projectStore',
      description: 'Real task state',
      status: 'in_progress',
      logs: [],
      subtasks: [],
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-01-02'),
    };
    getTasks.mockReturnValue([task]);

    expect(convertedTask(await convert())).toBe(task);
    expect(invalidateTasksCache).toHaveBeenCalledExactlyOnceWith(projectId);
    expect(getTasks).toHaveBeenCalledExactlyOnceWith(projectId);
    expect(invalidateTasksCache.mock.invocationCallOrder[0]).toBeLessThan(getTasks.mock.invocationCallOrder[0]);
  });

  it('loads the persisted task fields from disk when projectStore has no matching task', async () => {
    seedRoadmap({ linkedSpecId: specId });
    seedSpec(specId);

    expect(convertedTask(await convert())).toMatchObject({
      id: specId,
      specId,
      projectId,
      title: plan.feature,
      description: plan.description,
      status: plan.status,
      subtasks: [persistedSubtask],
      metadata: roadmapMetadata,
    });
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('treats a link outside the specs directory as stale even when the metadata matches', async () => {
    seedRoadmap({ linked_spec_id: '../x' });
    mkdirSync(specsDir);
    const outsideDir = path.join(projectDir, autoBuildPath, 'x');
    mkdirSync(outsideDir);
    writeJson(path.join(outsideDir, metadataFile), roadmapMetadata);
    const outsideBefore = snapshotSpec(outsideDir);

    const task = convertedTask(await convert());
    expect(task.specId).toBe('001-add-saved-filters');
    expect(readdirSync(specsDir)).toEqual([task.specId]);
    expect(savedFeature().linked_spec_id).toBe(task.specId);
    expect(snapshotSpec(outsideDir)).toEqual(outsideBefore);
  });

  it('repairs the link to the lowest numbered match without unarchiving it', async () => {
    seedSpec('003-later');
    const archivedDir = seedSpec(specId, { ...roadmapMetadata, archivedAt: '2026-01-01T00:00:00.000Z' });
    const before = snapshotSpec(archivedDir);

    expect(convertedTask(await convert()).specId).toBe(specId);
    expect(savedFeature().linked_spec_id).toBe(specId);
    expect(readdirSync(specsDir).sort()).toEqual([specId, '003-later']);
    expect(snapshotSpec(archivedDir)).toEqual(before);
  });
});

describe('findExistingRoadmapSpec', () => {
  it('chooses by numeric prefix and skips malformed metadata and ordinary files', () => {
    seedSpec('010-higher');
    seedSpec('2-first');
    seedSpec('unnumbered');
    const malformed = seedSpec('001-malformed', null);
    writeFileSync(path.join(malformed, metadataFile), '{ invalid JSON', 'utf-8');
    writeJson(path.join(specsDir, '000-not-a-directory'), roadmapMetadata);

    expect(findExistingRoadmapSpec(specsDir, featureId)).toBe('2-first');
  });

  it('returns null when the specs directory is missing', () => {
    expect(findExistingRoadmapSpec(specsDir, featureId)).toBeNull();
  });
});

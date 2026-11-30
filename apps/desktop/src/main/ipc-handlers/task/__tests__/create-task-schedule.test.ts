import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_BUILD_PATHS, getSpecsDir } from '../../../../shared/constants';
import type { TaskMetadata } from '../../../../shared/types';
import { mapStatusToPlanStatus } from '../../../../shared/utils/plan-status';
import type { ScheduleTrigger } from '../../../schedule-occurrence';
import { titleGenerator } from '../../../title-generator';
import { createTaskSpec } from '../create-task';

let projectPath: string;
vi.mock('electron', () => ({ app: { getPath: () => projectPath, isPackaged: false } }));
vi.mock('../../../project-store', () => ({
  projectStore: {
    getProject: () => ({ id: 'p1', path: projectPath, autoBuildPath: '.auto-claude' }),
    getTasks: () => [],
    invalidateTasksCache: vi.fn(),
  },
}));
vi.mock('../../../title-generator', () => ({ titleGenerator: { generateTitle: vi.fn() } }));
vi.mock('../../../sentry', () => ({ safeBreadcrumb: vi.fn() }));
vi.mock('../../../settings-utils', () => ({
  readSettingsFile: () => ({
    defaultTaskAgent: {
      mode: 'codex',
      phases: Object.fromEntries(['spec', 'planning', 'coding', 'qa'].map((phase) => [
        phase, { provider: 'openai', modelId: 'gpt-test', thinkingLevel: 'medium' },
      ])),
    },
  }),
}));

const occurrence = { scheduleId: 'schedule-1', scheduledFor: 123 };
const title = 'Update deps';
const description = 'Refresh dependency versions';
const metadata: TaskMetadata = { category: 'refactoring', tokenBudget: 1000.5 };
const createScheduled = (trigger: ScheduleTrigger) =>
  createTaskSpec('p1', title, description, metadata, { scheduleOccurrence: { ...occurrence, trigger } });
const specsDir = () => join(projectPath, getSpecsDir(undefined));
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf-8'));

beforeEach(() => {
  projectPath = mkdtempSync(join(tmpdir(), 'create-task-schedule-'));
});
afterEach(() => rmSync(projectPath, { recursive: true, force: true }));

function snapshot(dir: string) {
  return readdirSync(dir).sort().map((name) => {
    const file = join(dir, name);
    return { name, content: readFileSync(file, 'utf-8'), mtime: statSync(file).mtimeMs };
  });
}

describe('desktop scheduled task creation', () => {
  it('uses Codex naming for an untitled task when Codex is the default agent', async () => {
    vi.mocked(titleGenerator.generateTitle).mockResolvedValueOnce('Refresh dependencies');
    const result = await createTaskSpec('p1', '', description, metadata);

    expect(titleGenerator.generateTitle).toHaveBeenCalledWith(description, 'openai');
    expect(result.data).toMatchObject({ title: 'Refresh dependencies', metadata: { taskAgentMode: 'codex' } });
  });

  it('commits prepared metadata, requirements and a queued plan, then reuses without rewriting', async () => {
    const created = await createScheduled('auto');
    expect(created).toMatchObject({ success: true, outcome: 'created', data: { status: 'queue' } });
    const { specId, specsPath } = created.data!;
    const dir = specsPath!;
    expect(readJson(join(dir, 'task_metadata.json'))).toMatchObject({
      ...occurrence, sourceType: 'schedule', scheduleTrigger: 'auto',
      category: 'refactoring', tokenBudget: 1000, provider: 'openai', taskAgentMode: 'codex',
    });
    expect(readJson(join(dir, AUTO_BUILD_PATHS.REQUIREMENTS))).toEqual({
      task_description: description, workflow_type: 'refactoring',
    });
    const planPath = join(dir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN);
    const plan = readJson(planPath);
    expect(plan).toMatchObject({ feature: title, status: 'queue', planStatus: mapStatusToPlanStatus('queue'), phases: [] });

    // A reused task can already be running; return its persisted status, not queue.
    writeFileSync(planPath, JSON.stringify({ ...plan, status: 'in_progress' }));
    const before = snapshot(dir);
    expect(await createScheduled('auto')).toMatchObject({
      success: true, outcome: 'reused', data: { id: specId, specId, status: 'in_progress' },
    });
    expect(readdirSync(specsDir())).toEqual([specId]);
    expect(snapshot(dir)).toEqual(before);
  });

  it('repairs a partial occurrence in place', async () => {
    const created = await createScheduled('auto');
    const { specId, specsPath } = created.data!;
    const planPath = join(specsPath!, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN);
    rmSync(planPath);

    expect(await createScheduled('auto')).toMatchObject({
      success: true, outcome: 'repaired', data: { id: specId, specId, status: 'queue' },
    });
    expect(readdirSync(specsDir())).toEqual([specId]);
    expect(readJson(planPath)).toMatchObject({ status: 'queue' });
  });

  it('always creates a new spec for Run now, even at the same due time', async () => {
    const auto = await createScheduled('auto');
    const first = await createScheduled('manual');
    const second = await createScheduled('manual');
    for (const run of [first, second]) {
      expect(run).toMatchObject({ success: true, outcome: 'created', data: { status: 'queue' } });
      expect(readJson(join(run.data!.specsPath!, 'task_metadata.json'))).toMatchObject({
        ...occurrence, sourceType: 'schedule', scheduleTrigger: 'manual',
      });
    }
    expect(new Set([auto.data?.id, first.data?.id, second.data?.id]).size).toBe(3);
    expect(readdirSync(specsDir())).toHaveLength(3);
  });

  it('preserves the manual TASK_CREATE plan and response when options are absent', async () => {
    const result = await createTaskSpec('p1', title, description, metadata);
    expect(result).toMatchObject({ success: true, data: { status: 'backlog' } });
    expect(result).not.toHaveProperty('outcome');
    const dir = result.data!.specsPath!;
    expect(readJson(join(dir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN))).toMatchObject({ status: 'pending' });
    const saved = readJson(join(dir, 'task_metadata.json'));
    expect(saved.sourceType).toBe('manual');
    expect(saved).not.toHaveProperty('scheduleTrigger');
  });
});

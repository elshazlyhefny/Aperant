import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSpecsDir } from '../../shared/constants';
import {
  buildQueuedPlan,
  createScheduledOccurrenceSpec,
  findOccurrenceSpec,
  type OccurrenceFaultPoint,
  type ScheduleTrigger
} from '../schedule-occurrence';
import { getTaskWorktreePath } from '../worktree-paths';

const METADATA = 'task_metadata.json';
const REQUIREMENTS = 'requirements.json';
const PLAN = 'implementation_plan.json';
const COMMIT_ORDER = [METADATA, REQUIREMENTS, PLAN];
const KEY = { scheduleId: 'schedule-1', scheduledFor: Date.UTC(2026, 0, 1) };
const TITLE = 'Scheduled task';
const DESCRIPTION = 'Do the scheduled work';
const NOW_ISO = '2026-01-01T01:00:00.000Z';
const QUEUED_PLAN = buildQueuedPlan(TITLE, DESCRIPTION, NOW_ISO);

let root: string;
const project = () => ({ path: root });
const specsDir = () => path.join(root, getSpecsDir(undefined));

function buildFiles(trigger: ScheduleTrigger = 'auto') {
  return {
    metadata: { ...KEY, sourceType: 'schedule', scheduleTrigger: trigger },
    requirements: { task_description: DESCRIPTION, workflow_type: 'feature' },
    plan: QUEUED_PLAN
  };
}

function writeSpec(specId: string, files: Record<string, string> = {}, metadata: unknown = KEY, base = specsDir()) {
  const specDir = path.join(base, specId);
  mkdirSync(specDir, { recursive: true });
  writeFileSync(path.join(specDir, METADATA), JSON.stringify(metadata));
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(path.join(specDir, name), contents);
  }
  return { specId, specDir };
}

function snapshot(specDir: string) {
  return readdirSync(specDir).sort().map((name) => {
    const file = path.join(specDir, name);
    return { name, contents: readFileSync(file, 'utf-8'), mtimeMs: statSync(file).mtimeMs };
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'schedule-occurrence-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('findOccurrenceSpec', () => {
  it.each([
    { name: 'metadata only', files: {} },
    { name: 'metadata and requirements only', files: { [REQUIREMENTS]: '{}' } },
    { name: 'legacy truncated queue plan', files: { [REQUIREMENTS]: '{}', [PLAN]: '{"status":"queue"' } },
    { name: 'legacy pending plan', files: { [REQUIREMENTS]: '{}', [PLAN]: '{"status":"pending"}' } },
    { name: 'legacy backlog plan', files: { [REQUIREMENTS]: '{}', [PLAN]: '{"status":"backlog"}' } },
    { name: 'plan without status or progress', files: { [REQUIREMENTS]: '{}', [PLAN]: '{"phases":[]}' } },
    { name: 'truncated requirements', files: { [REQUIREMENTS]: '{"task_description":"Needs work"', [PLAN]: '{"status":"queue"}' } }
  ] as { name: string; files: Record<string, string> }[])('classifies $name as partial', ({ files }) => {
    const spec = writeSpec('001-partial', files);
    expect(findOccurrenceSpec(project(), KEY)).toEqual({ ...spec, state: 'partial' });
  });

  it.each(['pending', 'backlog'])('adopts an automatic task parked in %s', (status) => {
    const spec = writeSpec('001-parked', { [REQUIREMENTS]: '{}', [PLAN]: JSON.stringify({ status }) }, {
      ...KEY, scheduleTrigger: 'auto'
    });
    expect(findOccurrenceSpec(project(), KEY)).toEqual({ ...spec, state: 'usable' });
  });

  it.each(['queue', 'in_progress', 'done', 'unknown-status'])('adopts a complete legacy task with status %s', (status) => {
    const spec = writeSpec('001-complete', { [REQUIREMENTS]: '{}', [PLAN]: JSON.stringify({ status }) });
    expect(findOccurrenceSpec(project(), KEY)).toEqual({ ...spec, state: 'usable' });
  });

  it('adopts a task with non-empty plan phases even without requirements or status', () => {
    const spec = writeSpec('001-has-phases', { [PLAN]: '{"phases":[{}]}' });
    expect(findOccurrenceSpec(project(), KEY)).toEqual({ ...spec, state: 'usable' });
  });

  it('adopts a task with spec.md even when its plan has no status', () => {
    const spec = writeSpec('001-has-spec', { [PLAN]: '{}', 'spec.md': '# Work in progress' });
    expect(findOccurrenceSpec(project(), KEY)).toEqual({ ...spec, state: 'usable' });
  });

  it('uses worktree presence as progress but does not look up keys in worktree copies', () => {
    const spec = writeSpec('001-has-worktree');
    mkdirSync(getTaskWorktreePath(root, spec.specId), { recursive: true });
    expect(findOccurrenceSpec(project(), KEY)).toEqual({ ...spec, state: 'usable' });

    const otherKey = { ...KEY, scheduledFor: KEY.scheduledFor + 1 };
    writeSpec(spec.specId, {}, otherKey, path.join(getTaskWorktreePath(root, spec.specId), getSpecsDir(undefined)));
    expect(findOccurrenceSpec(project(), otherKey)).toBeUndefined();
  });

  it('uses the configured main specs directory', () => {
    const customProject = { ...project(), autoBuildPath: '.custom' };
    writeSpec('001-default');
    const spec = writeSpec('002-custom', {}, KEY, path.join(root, getSpecsDir(customProject.autoBuildPath)));
    expect(findOccurrenceSpec(customProject, KEY)).toEqual({ ...spec, state: 'partial' });
  });

  it('excludes manual triggers, other occurrences and unreadable metadata', () => {
    writeSpec('001-manual', { [REQUIREMENTS]: '{}', [PLAN]: '{"status":"queue"}' }, { ...KEY, scheduleTrigger: 'manual' });
    writeSpec('002-other-time', {}, { ...KEY, scheduledFor: KEY.scheduledFor + 1 });
    writeSpec('003-other-schedule', {}, { ...KEY, scheduleId: 'schedule-2' });
    writeSpec('004-bad-metadata', { [METADATA]: JSON.stringify(KEY).slice(0, -1) });
    expect(findOccurrenceSpec(project(), KEY)).toBeUndefined();
  });

  it('prefers the lowest-numbered usable spec, else the lowest-numbered partial spec', () => {
    const ready = { [REQUIREMENTS]: '{}', [PLAN]: '{"status":"queue"}' };
    writeSpec('1000-usable', ready);
    const usable = writeSpec('101-usable', ready);
    writeSpec('1001-partial');
    const partial = writeSpec('100-partial');

    expect(findOccurrenceSpec(project(), KEY)).toEqual({ ...usable, state: 'usable' });
    rmSync(usable.specDir, { recursive: true });
    rmSync(path.join(specsDir(), '1000-usable'), { recursive: true });
    expect(findOccurrenceSpec(project(), KEY)).toEqual({ ...partial, state: 'partial' });
  });

  it('returns undefined when the specs directory does not exist or cannot be read as a directory', () => {
    expect(findOccurrenceSpec(project(), KEY)).toBeUndefined();
    mkdirSync(path.dirname(specsDir()), { recursive: true });
    writeFileSync(specsDir(), 'not a directory');
    expect(findOccurrenceSpec(project(), KEY)).toBeUndefined();
  });
});

describe('createScheduledOccurrenceSpec', () => {
  it('commits the queued plan once and reuses it without rewriting any file', async () => {
    const desktop = { ...project(), id: 'desktop' };
    const daemon = { ...project(), id: 'headless' };
    const files = vi.fn(() => buildFiles());
    const onFileWritten = vi.fn();
    const options = { occurrence: KEY, onFileWritten };
    const created = await createScheduledOccurrenceSpec(desktop, TITLE, files, options);
    expect(created.outcome).toBe('created');
    expect(JSON.parse(readFileSync(path.join(created.specDir, PLAN), 'utf-8'))).toEqual({
      feature: TITLE, description: DESCRIPTION, created_at: NOW_ISO, updated_at: NOW_ISO,
      status: 'queue', planStatus: 'queued', phases: []
    });
    expect(onFileWritten.mock.calls).toEqual(COMMIT_ORDER.map((name) => [path.join(created.specDir, name)]));
    // Use distinguishable mtimes even on filesystems with coarse timestamp resolution.
    for (const name of COMMIT_ORDER) utimesSync(path.join(created.specDir, name), 1, 1);
    const before = snapshot(created.specDir);

    const reused = await createScheduledOccurrenceSpec(daemon, 'Different title', files, options);
    expect(reused).toEqual({ ...created, outcome: 'reused' });
    expect(files).toHaveBeenCalledTimes(1);
    expect(onFileWritten).toHaveBeenCalledTimes(3);
    expect(snapshot(created.specDir)).toEqual(before);
    expect(readdirSync(specsDir())).toEqual([created.specId]);
  });

  it('rechecks the occurrence under the lock when callers race', async () => {
    const files = vi.fn(() => buildFiles());
    const options = { occurrence: KEY };
    const results = await Promise.all([
      createScheduledOccurrenceSpec(project(), TITLE, files, options),
      createScheduledOccurrenceSpec(project(), 'Different title', files, options)
    ]);

    expect(results.map(({ outcome }) => outcome).sort()).toEqual(['created', 'reused']);
    expect(results[0].specId).toBe(results[1].specId);
    expect(readdirSync(specsDir())).toEqual([results[0].specId]);
    expect(files).toHaveBeenCalledTimes(1);
  });

  it('repairs a partial spec in place and leaves other matches untouched', async () => {
    const partial = writeSpec('003-partial');
    const other = writeSpec('004-other', { [PLAN]: '{"status":"pending"}' });
    const before = snapshot(other.specDir);
    const repaired = await createScheduledOccurrenceSpec(project(), TITLE, buildFiles, { occurrence: KEY });
    expect(repaired).toEqual({ ...partial, outcome: 'repaired' });
    expect(readdirSync(specsDir()).sort()).toEqual([partial.specId, other.specId]);
    expect(JSON.parse(readFileSync(path.join(partial.specDir, PLAN), 'utf-8'))).toEqual(QUEUED_PLAN);
    expect(findOccurrenceSpec(project(), KEY)).toEqual({ ...partial, state: 'usable' });
    expect(snapshot(other.specDir)).toEqual(before);
  });

  it('never rewrites a progressed spec, even with a truncated plan', async () => {
    const spec = writeSpec('001-progressed', { [PLAN]: '{"phases":[', 'spec.md': '# Work in progress' });
    const before = snapshot(spec.specDir);
    const files = vi.fn(() => buildFiles());
    const reused = await createScheduledOccurrenceSpec(project(), TITLE, files, { occurrence: KEY });
    expect(reused).toEqual({ ...spec, outcome: 'reused' });
    expect(files).not.toHaveBeenCalled();
    expect(snapshot(spec.specDir)).toEqual(before);
  });

  it('creates a separate manual task even when an automatic occurrence has the same key', async () => {
    const automatic = await createScheduledOccurrenceSpec(project(), TITLE, buildFiles, { occurrence: KEY });
    const manual = await createScheduledOccurrenceSpec(project(), TITLE, () => buildFiles('manual'), {});
    expect(manual.outcome).toBe('created');
    expect(manual.specId).not.toBe(automatic.specId);
    expect(readdirSync(manual.specDir).sort()).toEqual([...COMMIT_ORDER].sort());
    expect(JSON.parse(readFileSync(path.join(manual.specDir, METADATA), 'utf-8')).scheduleTrigger).toBe('manual');
    expect(findOccurrenceSpec(project(), KEY)?.specId).toBe(automatic.specId);
  });

  it.each([
    ['after-allocate', 0, undefined],
    ['after-metadata', 1, 'partial'],
    ['after-requirements', 2, 'partial'],
    ['after-commit', 3, 'usable']
  ] as const)('leaves only the expected files after creation stops at %s', async (fault, fileCount, state) => {
    const written: string[] = [];
    const crash = new Error(fault);
    await expect(createScheduledOccurrenceSpec(project(), TITLE, buildFiles, {
      occurrence: KEY,
      onFileWritten: (file) => { written.push(path.basename(file)); },
      onFaultPoint: (point) => { if (point === fault) throw crash; }
    })).rejects.toBe(crash);

    const dirs = readdirSync(specsDir());
    expect(dirs).toHaveLength(1);
    const [specId] = dirs;
    const specDir = path.join(specsDir(), specId);
    expect(written).toEqual(COMMIT_ORDER.slice(0, fileCount));
    // Exact listing also catches any atomic-write temporary files left behind.
    expect(readdirSync(specDir).sort()).toEqual([...written].sort());
    expect(findOccurrenceSpec(project(), KEY)).toEqual(state ? { specDir, specId, state } : undefined);
  });

  it.each([
    ['after-metadata', 1, 'partial'],
    ['after-requirements', 2, 'partial'],
    ['after-commit', 3, 'usable']
  ] as const)('deletes the legacy pending plan before repair can stop at %s', async (fault, fileCount, state) => {
    const oldRequirements = '{"task_description":"Old requirements"}';
    const spec = writeSpec('001-legacy', { [REQUIREMENTS]: oldRequirements, [PLAN]: '{"status":"pending"}' });
    const written: string[] = [];
    const seenFaultPoints: OccurrenceFaultPoint[] = [];
    const crash = new Error(fault);
    await expect(createScheduledOccurrenceSpec(project(), TITLE, buildFiles, {
      occurrence: KEY,
      onFileWritten: (file) => { written.push(path.basename(file)); },
      onFaultPoint: (point) => {
        seenFaultPoints.push(point);
        if (point === fault) throw crash;
      }
    })).rejects.toBe(crash);

    expect(readdirSync(specsDir())).toEqual([spec.specId]);
    expect(seenFaultPoints).toEqual(['after-metadata', 'after-requirements', 'after-commit'].slice(0, fileCount));
    expect(written).toEqual(COMMIT_ORDER.slice(0, fileCount));
    expect(readdirSync(spec.specDir).sort()).toEqual(COMMIT_ORDER.slice(0, Math.max(2, fileCount)).sort());
    expect(readFileSync(path.join(spec.specDir, METADATA), 'utf-8')).toBe(JSON.stringify(buildFiles().metadata, null, 2));
    expect(readFileSync(path.join(spec.specDir, REQUIREMENTS), 'utf-8')).toBe(
      fileCount === 1 ? oldRequirements : JSON.stringify(buildFiles().requirements, null, 2)
    );
    expect(findOccurrenceSpec(project(), KEY)).toEqual({ ...spec, state });
  });
});

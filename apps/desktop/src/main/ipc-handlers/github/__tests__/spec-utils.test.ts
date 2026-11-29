import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../../../shared/types';
import { createOrReuseSpecForIssue, createSpecForIssue } from '../spec-utils';

vi.mock('../../../settings-utils', () => ({ readSettingsFile: () => undefined }));

const failState = vi.hoisted(() => ({ on: false }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const write: typeof actual.writeFileSync = (file, data, options) => {
    // Target the spec write, not the allocator's lock file writes.
    if (failState.on && path.basename(String(file)) === 'requirements.json') {
      throw new Error('disk full');
    }
    actual.writeFileSync(file, data, options);
  };
  return { ...actual, default: actual, writeFileSync: write };
});

describe('GitHub desktop spec creation', () => {
  let project: Project;
  let specsDir: string;
  const githubUrl = 'https://github.com/o/a/issues/7';

  const dirs = () => readdirSync(specsDir).sort();
  const importIssue = (title = 'Original title', url = githubUrl, description = 'Original body') =>
    createOrReuseSpecForIssue(project, 7, title, description, url, ['bug'], 'main');

  beforeEach(() => {
    const projectDir = mkdtempSync(path.join(tmpdir(), 'github-spec-'));
    project = { path: projectDir, autoBuildPath: '.auto-claude' } as Project;
    specsDir = path.join(projectDir, '.auto-claude', 'specs');
    mkdirSync(specsDir, { recursive: true });
  });

  afterEach(() => {
    failState.on = false;
    rmSync(project.path, { recursive: true, force: true });
  });

  it('creates a spec once and returns the stored data on repeat', async () => {
    const first = await importIssue();
    const second = await importIssue('Original title', githubUrl, 'Edited body');

    expect(first.status).toBe('created');
    expect(first.metadata).toEqual({
      sourceType: 'github',
      githubIssueNumber: 7,
      githubUrl,
      category: 'bug_fix',
      baseBranch: 'main',
    });
    expect(second).toEqual({ ...first, status: 'existing' });
    expect(dirs()).toEqual([first.specId]);
  });

  it('creates only one spec for concurrent imports', async () => {
    const [first, second] = await Promise.all([importIssue(), importIssue()]);

    expect([first.status, second.status].sort()).toEqual(['created', 'existing']);
    expect(second.specId).toBe(first.specId);
    expect(dirs()).toEqual([first.specId]);
  });

  it('creates a separate spec for the same issue number in another repo', async () => {
    const first = await importIssue();
    const other = await importIssue('Original title', 'https://github.com/o/b/issues/7');

    expect(other.status).toBe('created');
    expect(other.specId).not.toBe(first.specId);
    expect(dirs()).toEqual([first.specId, other.specId].sort());
  });

  it('keeps the original slug when the title changes', async () => {
    const first = await importIssue();
    const renamed = await importIssue('Renamed title');

    expect(first.specId).toMatch(/-original-title$/);
    expect(renamed).toMatchObject({ status: 'existing', specId: first.specId });
    expect(dirs()).toEqual([first.specId]);
  });

  it('matches repos case-insensitively', async () => {
    const first = await importIssue('Original title', 'https://github.com/Owner/Repo/issues/7');
    const second = await importIssue('Original title', 'https://github.com/owner/repo/issues/7');

    expect(second).toMatchObject({ status: 'existing', specId: first.specId });
    expect(dirs()).toEqual([first.specId]);
  });

  it('ignores missing and malformed metadata without removing those directories', async () => {
    const malformedDir = path.join(specsDir, '001-malformed');
    const malformedMetadata = path.join(malformedDir, 'task_metadata.json');
    mkdirSync(malformedDir);
    writeFileSync(malformedMetadata, '{not json');
    mkdirSync(path.join(specsDir, '002-stray'));

    const task = await importIssue();

    expect(task.status).toBe('created');
    expect(dirs()).toEqual(['001-malformed', '002-stray', task.specId]);
    expect(readFileSync(malformedMetadata, 'utf-8')).toBe('{not json');
  });

  it('reuses the lowest-numbered spec among legacy duplicates', async () => {
    for (const specId of ['005-y', '003-x']) {
      const specDir = path.join(specsDir, specId);
      mkdirSync(specDir);
      writeFileSync(
        path.join(specDir, 'task_metadata.json'),
        JSON.stringify({ sourceType: 'github', githubIssueNumber: 7, githubUrl })
      );
    }

    const task = await importIssue();

    expect(task).toMatchObject({ status: 'existing', specId: '003-x' });
    expect(dirs()).toEqual(['003-x', '005-y']);
  });

  it('always creates a new spec with the legacy wrapper and keeps its return shape', async () => {
    const imported = await importIssue();
    const task = await createSpecForIssue(project, 7, 'Investigate issue', 'Investigation', githubUrl);

    expect(task.specId).not.toBe(imported.specId);
    expect(task).not.toHaveProperty('status');
    expect(dirs()).toEqual([imported.specId, task.specId].sort());
  });

  it.each([
    ['createSpecForIssue', createSpecForIssue],
    ['createOrReuseSpecForIssue', createOrReuseSpecForIssue],
  ] as const)('%s removes the partial spec if a write fails', async (_name, create) => {
    const existing = await importIssue();
    failState.on = true;

    await expect(
      create(project, 8, 'Another issue', 'Another body', 'https://github.com/o/a/issues/8')
    ).rejects.toThrow('disk full');
    expect(dirs()).toEqual([existing.specId]);
  });

  it('creates without deduping when the URL cannot be parsed', async () => {
    const first = await importIssue('Original title', 'not an issue URL');
    const second = await importIssue('Original title', 'not an issue URL');

    expect(first.status).toBe('created');
    expect(second.status).toBe('created');
    expect(second.specId).not.toBe(first.specId);
    expect(dirs()).toEqual([first.specId, second.specId].sort());
  });
});

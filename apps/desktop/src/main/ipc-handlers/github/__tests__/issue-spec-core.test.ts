import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildGitHubIssueImportDescription,
  createOrReuseGitHubIssueSpec,
  determineCategoryFromLabels,
  findExistingGitHubIssueSpec,
  parseGitHubIssueUrl,
} from '../issue-spec-core';

const failState = vi.hoisted(() => ({ on: false }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const write: typeof actual.writeFileSync = (file, data, options) => {
    // zeenha fork: target a spec write, not the allocator's lock file writes.
    if (failState.on && String(file).endsWith('requirements.json')) throw new Error('disk full');
    actual.writeFileSync(file, data, options);
  };
  return { ...actual, default: actual, writeFileSync: write };
});

const htmlUrl = 'https://github.com/Owner/Repo/issues/7';
const input = {
  repo: 'owner/repo',
  issueNumber: 7,
  title: 'A sample issue',
  description: 'Line one\n\nLine two',
  htmlUrl,
  labels: ['Bug'],
};

const sourceMetadata = {
  sourceType: 'github',
  githubIssueNumber: 7,
  githubUrl: htmlUrl,
};

const files = ['implementation_plan.json', 'requirements.json', 'task_metadata.json'];

describe('parseGitHubIssueUrl', () => {
  it('preserves owner and repo case and allows valid repo characters', () => {
    expect(parseGitHubIssueUrl('https://GITHUB.COM/Owner_.1/My-Repo/issues/7')).toEqual({
      repo: 'Owner_.1/My-Repo',
      issueNumber: 7,
    });
    expect(parseGitHubIssueUrl('http://github.com/o/r/issues/9007199254740991')).toEqual({
      repo: 'o/r',
      issueNumber: Number.MAX_SAFE_INTEGER,
    });
  });

  it.each([
    'https://git.example/o/r/issues/7',
    'https://github.com.example/o/r/issues/7',
    'https://github.com:8443/o/r/issues/7',
    'https://github.com/o/r/pull/7',
    'https://github.com/o/r/issues/7/timeline',
    'https://github.com/o/r/issues/7/',
    'https://github.com/o/r!/issues/7',
    'https://user:password@github.com/o/r/issues/7',
    'https://github.com/o/r/issues/012',
    'https://github.com/o/r/issues/0',
    'https://github.com/o/r/issues/9007199254740992',
    'ftp://github.com/o/r/issues/7',
    'not a URL',
    7,
  ])('rejects %s as an issue URL', (url) => {
    expect(parseGitHubIssueUrl(url)).toBeNull();
  });
});

describe('buildGitHubIssueImportDescription', () => {
  const issue = { number: 7, title: 'A sample issue', html_url: htmlUrl };

  it('matches the desktop import template with labels and a body', () => {
    expect(buildGitHubIssueImportDescription({ ...issue, body: 'Two\nparagraphs', labels: ['Bug', 'help wanted'] })).toBe(
      '# A sample issue\n\n**GitHub Issue:** [#7](https://github.com/Owner/Repo/issues/7)\n**Labels:** Bug, help wanted\n\n## Description\n\nTwo\nparagraphs\n',
    );
  });

  it('keeps the empty labels line and substitutes for a null body', () => {
    expect(buildGitHubIssueImportDescription({ ...issue, body: null, labels: [] })).toBe(
      '# A sample issue\n\n**GitHub Issue:** [#7](https://github.com/Owner/Repo/issues/7)\n\n\n## Description\n\nNo description provided.\n',
    );
  });
});

it('preserves category precedence and matches ci and cd only as whole words', () => {
  expect(determineCategoryFromLabels(['security', 'BUG'])).toBe('bug_fix');
  expect(determineCategoryFromLabels(['CI: pipeline'])).toBe('infrastructure');
  expect(determineCategoryFromLabels(['ci/cd'])).toBe('infrastructure');
  expect(determineCategoryFromLabels(['acid', 'decide'])).toBe('feature');
});

describe('GitHub issue spec storage', () => {
  let project: { path: string; autoBuildPath?: string };
  let specsDir: string;

  beforeEach(() => {
    project = { path: mkdtempSync(path.join(tmpdir(), 'github-issue-spec-')), autoBuildPath: 'custom-build' };
    specsDir = path.join(project.path, 'custom-build', 'specs');
  });

  afterEach(() => {
    failState.on = false;
    rmSync(project.path, { recursive: true, force: true });
  });

  function makeSpec(name: string, metadata?: string): string {
    const specDir = path.join(specsDir, name);
    mkdirSync(specDir, { recursive: true });
    if (metadata !== undefined) writeFileSync(path.join(specDir, 'task_metadata.json'), metadata, 'utf-8');
    return specDir;
  }

  it('finds nothing when the specs directory does not exist', () => {
    expect(findExistingGitHubIssueSpec(specsDir, 'owner/repo', 7)).toBeNull();
  });

  it('uses both issue numbers, source, and case-insensitive repo identity', () => {
    makeSpec('001-other-repo', JSON.stringify({ ...sourceMetadata, githubUrl: 'https://github.com/o/other/issues/7' }));
    makeSpec('002-wrong-url-number', JSON.stringify({ ...sourceMetadata, githubUrl: 'https://github.com/Owner/Repo/issues/8' }));
    makeSpec('003-wrong-metadata-number', JSON.stringify({ ...sourceMetadata, githubIssueNumber: 8 }));
    makeSpec('004-not-github', JSON.stringify({ ...sourceMetadata, sourceType: 'manual' }));
    makeSpec('005-no-url', JSON.stringify({ ...sourceMetadata, githubUrl: undefined }));
    makeSpec('006-malformed', '{');
    makeSpec('007-stray');
    const archived = makeSpec('008-archived', JSON.stringify(sourceMetadata));
    writeFileSync(path.join(archived, 'implementation_plan.json'), '{"status":"archived"}', 'utf-8');

    expect(findExistingGitHubIssueSpec(specsDir, 'OWNER/repo', 7)).toBe('008-archived');
    expect(findExistingGitHubIssueSpec(specsDir, 'owner/elsewhere', 7)).toBeNull();
  });

  it('selects the lowest numeric prefix, then the lexically first directory', () => {
    for (const name of ['!unprefixed', '10-later', '2-z', '2-a']) {
      makeSpec(name, JSON.stringify(sourceMetadata));
    }
    expect(findExistingGitHubIssueSpec(specsDir, 'owner/repo', 7)).toBe('2-a');
  });

  it('writes exactly the three desktop-compatible files without settings', async () => {
    const result = await createOrReuseGitHubIssueSpec(project, {
      ...input,
      title: ' A\x00 sample issue ',
      description: ' Line one\n\nLine \x00two\n',
      labels: ['B\x00ug'],
    }, { reuseExisting: true, baseBranch: 'main' });
    const metadata = { ...sourceMetadata, category: 'bug_fix', baseBranch: 'main' };
    expect(result).toEqual({
      status: 'created',
      specId: '001-a-sample-issue',
      specDir: path.join(specsDir, '001-a-sample-issue'),
      taskDescription: input.description,
      metadata,
    });
    const read = (file: string) => readFileSync(path.join(result.specDir, file), 'utf-8');
    expect(readdirSync(result.specDir).sort()).toEqual(files);
    const { created_at } = JSON.parse(read('implementation_plan.json'));
    expect(new Date(created_at).toISOString()).toBe(created_at);
    expect(read('implementation_plan.json')).toBe(JSON.stringify({
      feature: input.title,
      description: input.description,
      created_at,
      updated_at: created_at,
      status: 'pending',
      phases: [],
    }, null, 2));
    expect(read('requirements.json')).toBe(JSON.stringify({
      task_description: input.description,
      workflow_type: 'feature',
    }, null, 2));
    expect(read('task_metadata.json')).toBe(JSON.stringify(metadata, null, 2));
  });

  it('returns the original spec and leaves its files unchanged when reusing it', async () => {
    const first = await createOrReuseGitHubIssueSpec(project, input, { reuseExisting: true });
    const readFiles = () => readdirSync(first.specDir).sort().map((name) => [name, readFileSync(path.join(first.specDir, name), 'utf-8')]);
    const before = readFiles();
    const second = await createOrReuseGitHubIssueSpec(project, {
      ...input,
      title: 'Renamed issue',
      description: 'Changed description',
      labels: [],
    }, { reuseExisting: true, baseBranch: 'another-branch' });

    expect(second).toEqual({ ...first, status: 'existing' });
    expect(readdirSync(specsDir)).toEqual([first.specId]);
    expect(readFiles()).toEqual(before);
  });

  it('uses an empty description when existing requirements are unreadable', async () => {
    const specDir = makeSpec('001-legacy', JSON.stringify(sourceMetadata));
    const result = await createOrReuseGitHubIssueSpec(project, input, { reuseExisting: true });
    expect(result).toEqual({
      status: 'existing',
      specId: '001-legacy',
      specDir,
      taskDescription: '',
      metadata: sourceMetadata,
    });
    expect(readdirSync(specDir)).toEqual(['task_metadata.json']);
  });

  it('removes the partially written spec and propagates a write failure', async () => {
    failState.on = true;
    await expect(createOrReuseGitHubIssueSpec(project, input, { reuseExisting: true })).rejects.toThrow('disk full');
    expect(readdirSync(specsDir)).toEqual([]);
  });
});

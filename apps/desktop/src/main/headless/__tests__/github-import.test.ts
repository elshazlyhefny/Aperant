import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_BUILD_PATHS, getSpecsDir } from '../../../shared/constants';
import type { Project } from '../../../shared/types';
import { WorkerBridgeCore } from '../../ai/agent/worker-bridge-core';
import { createDeliveryReceiptRecorder } from '../../delivery-receipts';
import { createGitHubWriter } from '../../ipc-handlers/forge/github-writer';
import { buildGitHubIssueImportDescription } from '../../ipc-handlers/github/issue-spec-core';
import { createOrReuseSpecForIssue, createSpecForIssue } from '../../ipc-handlers/github/spec-utils';
import { readMetadata } from '../../ipc-handlers/issue-writeback/common';
import { resolveHeadlessAuth } from '../auth';
import { runCli } from '../cli';
import { importGitHubIssue } from '../github-import';
import { createHeadlessSpec } from '../new-spec';
import { runHeadlessTask } from '../run-task';
import { runServe } from '../serve';
import { resolveHeadlessProject } from '../shared';
import { type HeadlessProject, listHeadlessTasks, queueHeadlessTask } from '../task-store';
import { resolveHeadlessWritebackSettings } from '../writeback';

vi.mock('../../ai/agent/worker-bridge-core', () => ({ WorkerBridgeCore: vi.fn() }));
vi.mock('../../settings-utils', () => ({ readSettingsFile: () => undefined }));
vi.mock('../auth', () => ({ resolveHeadlessAuth: vi.fn() }));
vi.mock('../new-spec', () => ({ createHeadlessSpec: vi.fn() }));
vi.mock('../run-task', () => ({ runHeadlessTask: vi.fn() }));
vi.mock('../serve', () => ({ runServe: vi.fn() }));
vi.mock('../task-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../task-store')>()),
  queueHeadlessTask: vi.fn(),
}));

const failState = vi.hoisted(() => ({ on: false }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const write: typeof actual.writeFileSync = (file, data, options) => {
    // zeenha fork: fail a spec write, not the allocator's lock file writes.
    if (failState.on && String(file).endsWith('requirements.json')) throw new Error('disk full');
    actual.writeFileSync(file, data, options);
  };
  return { ...actual, default: actual, writeFileSync: write };
});

const issue = {
  number: 7,
  html_url: 'https://github.com/o/r/issues/7',
  title: 'Fix the widget',
  body: 'The widget does not open.',
  labels: [{ name: 'bug' }, 'help wanted', { name: 42 }, 1, null],
};
const endpoint = 'https://api.github.com/repos/o/r/issues/7';
const fakeToken = 'fake-test-token';
const sentinel = 'private response text';
const autoBuildPath = '.auto-claude';
const envFile = '.env';

function mockFetch(payload: unknown = issue, status = 200) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(payload), { status }));
}

// zeenha fork: use the real shared allocator in a temp project; never contact GitHub.
describe('importGitHubIssue', () => {
  let project: HeadlessProject;
  let specsDir: string;

  beforeEach(() => {
    project = { id: 'test', path: mkdtempSync(path.join(tmpdir(), 'headless-github-import-')), autoBuildPath };
    specsDir = path.join(project.path, getSpecsDir(project.autoBuildPath));
  });

  afterEach(() => {
    failState.on = false;
    rmSync(project.path, { recursive: true, force: true });
  });

  function writeEnv(content = `GITHUB_REPO=o/r\nGITHUB_TOKEN=${fakeToken}\n`): void {
    const dir = path.join(project.path, autoBuildPath);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, envFile), content);
  }

  function specEntries(): string[] {
    return existsSync(specsDir) ? readdirSync(specsDir).sort() : [];
  }

  function specFiles(specDir: string) {
    return Object.fromEntries(readdirSync(specDir).map((file) => [file, readFileSync(path.join(specDir, file), 'utf-8')]));
  }

  it('makes exactly one read-only request and creates a local backlog spec', async () => {
    writeEnv();
    const fetch = mockFetch();
    const result = await importGitHubIssue(project, { issueNumber: 7, baseBranch: 'release' }, { fetch, env: {} });
    const specId = '001-fix-the-widget';
    const specDir = path.join(specsDir, specId);
    expect(result).toEqual({ ok: true, result: 'created', specId, specDir, repo: 'o/r', issueNumber: 7 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(endpoint);
    expect(init?.method ?? 'GET').toBe('GET');
    expect(init?.body).toBeUndefined();

    expect(specEntries()).toEqual([specId]);
    const files = specFiles(specDir);
    expect(Object.keys(files).sort()).toEqual(['implementation_plan.json', 'requirements.json', 'task_metadata.json']);
    expect(JSON.parse(files[AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN])).toMatchObject({
      feature: issue.title, status: 'pending', phases: [],
    });
    expect(JSON.parse(files[AUTO_BUILD_PATHS.REQUIREMENTS]).task_description).toBe(
      `# ${issue.title}\n\n**GitHub Issue:** [#7](${issue.html_url})\n**Labels:** bug, help wanted\n\n## Description\n\n${issue.body}`,
    );
    expect(JSON.parse(files['task_metadata.json'])).toMatchObject({
      sourceType: 'github', githubIssueNumber: 7, githubUrl: issue.html_url, baseBranch: 'release', category: 'bug_fix',
    });
    expect(Object.values(files).join('\n')).not.toContain(fakeToken);
  });

  it('reuses an existing spec without modifying its files, even if the issue title changed', async () => {
    writeEnv();
    const created = await importGitHubIssue(project, { issueNumber: 7 }, { fetch: mockFetch(), env: {} });
    if (!created.ok) throw new Error(created.error);
    const before = specFiles(created.specDir);
    const fetch = mockFetch({ ...issue, title: 'A renamed issue' });
    const result = await importGitHubIssue(project, { issueNumber: 7 }, { fetch, env: {} });
    expect(result).toEqual({ ...created, result: 'already_imported' });
    expect(specEntries()).toEqual([created.specId]);
    expect(specFiles(created.specDir)).toEqual(before);
  });

  it.each([
    ['missing env file', undefined],
    ['missing repo', `GITHUB_TOKEN=${fakeToken}\n`],
    ['malformed repo', 'GITHUB_REPO=not-a-repo\n'],
  ])('reports repository configuration first: %s', async (_name, content) => {
    if (content !== undefined) writeEnv(content);
    const fetch = mockFetch();
    expect(await importGitHubIssue(project, { issueNumber: 7, repo: 'o/r' }, { fetch, env: {} })).toEqual({
      ok: false, error: `GitHub repository is not configured: set GITHUB_REPO=owner/name in ${autoBuildPath}/${envFile}`,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(specsDir)).toBe(false);
  });

  it.each(['o/other', 'malformed', ''])('rejects --repo %j before checking the token', async (repo) => {
    writeEnv('GITHUB_REPO=o/r\n');
    const fetch = mockFetch();
    expect(await importGitHubIssue(project, { issueNumber: 7, repo }, { fetch, env: {} })).toEqual({
      ok: false, error: `Repository mismatch: requested ${repo}, project is configured for o/r`,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(specsDir)).toBe(false);
  });

  it('accepts a case-insensitive GitHub URL assertion without overriding the configured repo', async () => {
    writeEnv(`GITHUB_REPO=git@github.com:o/r.git\nGITHUB_TOKEN=${fakeToken}\n`);
    const fetch = mockFetch({ ...issue, html_url: 'https://github.com/O/R/issues/7', pull_request: null });
    expect(await importGitHubIssue(project, { issueNumber: 7, repo: 'https://github.com/O/R.git' }, { fetch, env: {} }))
      .toMatchObject({ ok: true, repo: 'o/r' });
    expect(fetch.mock.calls[0][0]).toBe(endpoint);
  });

  it('rejects a missing token without fetching or allocating', async () => {
    writeEnv('GITHUB_REPO=o/r\n');
    const fetch = mockFetch();
    expect(await importGitHubIssue(project, { issueNumber: 7 }, { fetch, env: {} })).toEqual({
      ok: false, error: `No GitHub token: set GITHUB_TOKEN in ${autoBuildPath}/${envFile}, or GITHUB_TOKEN/GH_TOKEN in the environment`,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(specsDir)).toBe(false);
  });

  it.each([
    { envFileToken: 'file-test-token', env: { GITHUB_TOKEN: 'env-test-token', GH_TOKEN: 'gh-test-token' }, expected: 'file-test-token' },
    { envFileToken: '', env: { GITHUB_TOKEN: 'env-test-token', GH_TOKEN: 'gh-test-token' }, expected: 'env-test-token' },
    { envFileToken: '', env: { GH_TOKEN: 'gh-test-token' }, expected: 'gh-test-token' },
  ])('uses $expected with file, GITHUB_TOKEN, then GH_TOKEN precedence', async ({ envFileToken, env, expected }) => {
    writeEnv(`GITHUB_REPO=o/r\nGITHUB_TOKEN=${envFileToken}\n`);
    const fetch = mockFetch({ ...issue, body: 42, labels: null });
    const result = await importGitHubIssue(project, { issueNumber: 7 }, { fetch, env });
    if (!result.ok) throw new Error(result.error);
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('Authorization')).toBe(`Bearer ${expected}`);
    expect(specFiles(result.specDir)[AUTO_BUILD_PATHS.REQUIREMENTS]).toContain('No description provided.');
  });

  describe('fetch and validation failures', () => {
    beforeEach(() => {
      writeEnv('GITHUB_REPO=o/r\n');
      mkdirSync(path.join(specsDir, '001-existing'), { recursive: true });
    });

    async function expectFailure(fetch: ReturnType<typeof mockFetch>, error: string) {
      const before = JSON.stringify(specEntries());
      const result = await importGitHubIssue(project, { issueNumber: 7 }, { fetch, env: { GH_TOKEN: fakeToken } });
      expect(result).toEqual({ ok: false, error });
      expect(JSON.stringify(result)).not.toContain(fakeToken);
      expect(JSON.stringify(result)).not.toContain(sentinel);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(specEntries())).toBe(before);
    }

    it.each([
      [404, 'Issue o/r#7 not found'],
      [410, 'Issue o/r#7 not found'],
      [401, "No access to o/r#7 (check the token's repository access)"],
      [403, "No access to o/r#7 (check the token's repository access)"],
      [500, 'Could not fetch o/r#7 (HTTP 500)'],
    ])('maps HTTP %s without echoing the response body or token', async (status, error) => {
      await expectFailure(mockFetch({ message: `${sentinel}: ${fakeToken}` }, status), error);
    });

    it('hides details of a network failure', async () => {
      const fetch = mockFetch().mockRejectedValueOnce(new Error(`${sentinel}: ${fakeToken}`));
      await expectFailure(fetch, 'Could not fetch o/r#7 (network error)');
    });

    it.each([
      ['non-object', sentinel, 'Could not fetch o/r#7 (unexpected response)'],
      ['null', null, 'Could not fetch o/r#7 (unexpected response)'],
      ['pull request', { ...issue, pull_request: {}, html_url: 'https://github.com/o/r/pull/7' }, 'o/r#7 is a pull request, not an issue'],
      ['wrong number', { ...issue, number: 8 }, 'Repository mismatch: GitHub returned a different issue for o/r#7'],
      ['string number', { ...issue, number: '7' }, 'Repository mismatch: GitHub returned a different issue for o/r#7'],
      ['transferred issue', { ...issue, html_url: 'https://github.com/o/other/issues/99', number: 99 }, 'Repository mismatch: o/r#7 now lives at o/other#99'],
      ['URL with a different number', { ...issue, html_url: 'https://github.com/o/r/issues/8' }, 'Repository mismatch: o/r#7 now lives at o/r#8'],
      ['unexpected URL', { ...issue, html_url: sentinel }, 'Repository mismatch: GitHub returned an unexpected URL for o/r#7'],
      ['missing title', { ...issue, title: undefined }, 'Could not fetch o/r#7 (unexpected response)'],
    ])('rejects %s before allocating', async (_name, payload, error) => {
      await expectFailure(mockFetch(payload), error);
    });
  });

  it('dedupes concurrent imports under the same lock', async () => {
    writeEnv();
    const deps = { fetch: mockFetch(), env: {} };
    const [first, second] = await Promise.all([
      importGitHubIssue(project, { issueNumber: 7 }, deps),
      importGitHubIssue(project, { issueNumber: 7 }, deps),
    ]);
    if (!first.ok || !second.ok) throw new Error(JSON.stringify([first, second]));
    expect([first.result, second.result].sort()).toEqual(['already_imported', 'created']);
    expect(first.specId).toBe(second.specId);
    expect(specEntries()).toEqual([first.specId]);
  });

  it('imports the same number from different configured repos into separate specs', async () => {
    for (const repo of ['o/a', 'o/b']) {
      writeEnv(`GITHUB_REPO=${repo}\nGITHUB_TOKEN=${fakeToken}\n`);
      const fetch = mockFetch({ ...issue, html_url: `https://github.com/${repo}/issues/7` });
      expect(await importGitHubIssue(project, { issueNumber: 7 }, { fetch, env: {} }))
        .toMatchObject({ ok: true, result: 'created', repo });
    }
    expect(specEntries()).toHaveLength(2);
  });

  it('rolls back the spec if a local write fails', async () => {
    writeEnv();
    failState.on = true;
    expect(await importGitHubIssue(project, { issueNumber: 7 }, { fetch: mockFetch(), env: {} }))
      .toEqual({ ok: false, error: 'Could not import o/r#7: disk full' });
    expect(specEntries()).toEqual([]);
  });
});

// zeenha fork: exercise the real desktop writer, CLI, and task readers against the same on-disk format.
describe('compatibility with desktop, readers and write-back', () => {
  const roots: string[] = [];
  const specFiles = [AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN, AUTO_BUILD_PATHS.REQUIREMENTS, 'task_metadata.json'];
  const labels = ['bug', 'help wanted'];
  const description = buildGitHubIssueImportDescription({ ...issue, labels });
  const unexpectedFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected global fetch'));
  let project: HeadlessProject;
  let specsDir: string;

  function makeProject(): HeadlessProject {
    const dir = mkdtempSync(path.join(tmpdir(), 'github-import-compat-'));
    roots.push(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    mkdirSync(path.join(dir, autoBuildPath));
    writeFileSync(path.join(dir, autoBuildPath, envFile), `GITHUB_REPO=o/r\nGITHUB_TOKEN=${fakeToken}\n`);
    return resolveHeadlessProject(dir);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', unexpectedFetch);
    project = makeProject();
    specsDir = path.join(project.path, getSpecsDir(project.autoBuildPath));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
    for (const mock of [
      queueHeadlessTask, runHeadlessTask, createHeadlessSpec, runServe, resolveHeadlessAuth, WorkerBridgeCore, unexpectedFetch,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  async function importFromCli(result: 'created' | 'already_imported'): Promise<string> {
    const fetch = mockFetch();
    const out = vi.fn<(text: string) => void>();
    const err = vi.fn<(text: string) => void>();
    const code = await runCli(['import', 'github', '7', '--project', project.path, '--json'], { fetch, env: {}, out, err });
    expect(code).toBe(0);
    expect(err).not.toHaveBeenCalled();
    expect(out).toHaveBeenCalledTimes(1);
    const [[stdout]] = out.mock.calls;
    expect(stdout).not.toContain(fakeToken);
    expect(stdout).not.toContain(issue.body);
    const response = JSON.parse(stdout) as { specId: string };
    expect(response).toEqual({
      specId: expect.any(String), result, forge: 'github', repo: 'o/r', issueNumber: 7, status: 'backlog',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [[url, init]] = fetch.mock.calls;
    expect(url).toBe(endpoint);
    expect(init?.method ?? 'GET').toBe('GET');
    expect(init?.body).toBeUndefined();
    return response.specId;
  }

  it('creates only a backlog spec that task readers and opt-in write-back recognize', async () => {
    const specId = await importFromCli('created');
    const specDir = path.join(specsDir, specId);
    const relativeSpec = path.join('specs', specId);
    // Ignore only the lock directory itself: any leftover lock or other file fails this check.
    const entries = readdirSync(path.join(project.path, autoBuildPath), { recursive: true })
      .filter((entry) => entry !== '.locks');
    expect(entries.sort()).toEqual([
      envFile, 'specs', relativeSpec, ...specFiles.map((file) => path.join(relativeSpec, file)),
    ].sort());
    expect(listHeadlessTasks(project)).toEqual([
      expect.objectContaining({ specId, title: issue.title, status: 'backlog' }),
    ]);
    const meta = readMetadata([specDir]);
    if (!meta) throw new Error('Imported spec has no write-back metadata');
    expect(meta).toMatchObject({ sourceType: 'github', githubIssueNumber: 7, githubUrl: issue.html_url });

    const post = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({}, { status: 201 }));
    vi.stubGlobal('fetch', post);
    const recorder = createDeliveryReceiptRecorder(project.path, specId);
    const { issue: settings } = resolveHeadlessWritebackSettings({ writeback: { github: true } });
    const text = 'Aperant: task is ready for review.';
    await createGitHubWriter(() => ({ token: fakeToken, repo: 'o/r' })).postOutcome({
      meta, project: project as unknown as Project, event: 'review_ready', text, settings, recorder,
    });
    expect(post).toHaveBeenCalledTimes(1);
    const [[url, init]] = post.mock.calls;
    expect(url).toBe(`${endpoint}/comments`);
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(JSON.stringify({ body: text }));
    expect(recorder.snapshot()).toEqual([
      expect.objectContaining({ operation: 'issue_comment', provider: 'github', event: 'review_ready', status: 'delivered', attempts: 1 }),
    ]);
  });

  it('writes the same three files as desktop creation apart from timestamps', async () => {
    const specId = await importFromCli('created');
    const desktopProject = makeProject();
    // Allocate a different spec number in the second project; compare the contents, not the directory names.
    mkdirSync(path.join(desktopProject.path, getSpecsDir(desktopProject.autoBuildPath), '001-unrelated'), { recursive: true });
    const desktop = await createSpecForIssue(
      desktopProject as unknown as Project, 7, issue.title, description, issue.html_url, labels,
    );
    expect(desktop.specId).not.toBe(specId);

    function contents(specDir: string, file: string): string {
      const raw = readFileSync(path.join(specDir, file), 'utf-8');
      return file === AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN
        ? raw.replace(/^(\s*"(?:created_at|updated_at)": )"[^"\r\n]*"/gm, '$1"<timestamp>"')
        : raw;
    }

    for (const file of specFiles) {
      expect(contents(path.join(specsDir, specId), file), file).toBe(contents(desktop.specDir, file));
    }
  });

  it('converges on one spec when headless and desktop import concurrently', async () => {
    const [headless, desktop] = await Promise.all([
      importGitHubIssue(project, { issueNumber: 7 }, { fetch: mockFetch(), env: {} }),
      createOrReuseSpecForIssue(project as unknown as Project, 7, issue.title, description, issue.html_url, labels),
    ]);
    if (!headless.ok) throw new Error(headless.error);
    expect(headless.result).toBe(desktop.status === 'created' ? 'already_imported' : 'created');
    expect(headless.specId).toBe(desktop.specId);
    expect(readdirSync(specsDir)).toEqual([desktop.specId]);
  });

  it('reuses a spec previously created by the non-deduping desktop path', async () => {
    const desktop = await createSpecForIssue(
      project as unknown as Project, 7, 'Earlier issue title', description, issue.html_url, labels,
    );
    expect(await importFromCli('already_imported')).toBe(desktop.specId);
    expect(readdirSync(specsDir)).toEqual([desktop.specId]);
  });
});

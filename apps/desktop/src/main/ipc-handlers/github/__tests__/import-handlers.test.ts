import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_BUILD_PATHS, IPC_CHANNELS } from '../../../../shared/constants';
import type { GitHubImportResult, IPCResult } from '../../../../shared/types';
import type { AgentManager } from '../../../agent';
import { registerImportIssues } from '../import-handlers';

type ImportHandler = (
  event: unknown,
  projectId: string,
  issueNumbers: number[]
) => Promise<IPCResult<GitHubImportResult>>;

const handlers = vi.hoisted(() => new Map<string, ImportHandler>());
const mockGithubFetch = vi.hoisted(() => vi.fn());
const startSpecCreation = vi.fn<AgentManager['startSpecCreation']>();
let projectDir: string;
let specsDir: string;

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: ImportHandler) => handlers.set(channel, fn) },
}));
vi.mock('../../../project-store', () => ({
  projectStore: {
    getProject: () => ({
      id: 'p1',
      path: projectDir,
      autoBuildPath: '.auto-claude',
      settings: { mainBranch: 'develop' },
    }),
  },
}));
vi.mock('../utils', () => ({
  getGitHubConfig: () => ({ token: 't', repo: 'o/r' }),
  githubFetch: (...args: unknown[]) => mockGithubFetch(...args),
}));
vi.mock('../../../settings-utils', () => ({ readSettingsFile: () => undefined }));

function importIssues(issueNumbers: number[]) {
  const handler = handlers.get(IPC_CHANNELS.GITHUB_IMPORT_ISSUES);
  if (!handler) throw new Error('GitHub import handler not registered');
  return handler({}, 'p1', issueNumbers);
}

describe('GITHUB_IMPORT_ISSUES', () => {
  beforeEach(() => {
    projectDir = mkdtempSync(path.join(os.tmpdir(), 'gh-import-'));
    specsDir = path.join(projectDir, '.auto-claude', 'specs');
    handlers.clear();
    startSpecCreation.mockClear();
    mockGithubFetch.mockReset();
    mockGithubFetch.mockImplementation(async (_token: string, endpoint: string) => {
      const number = Number(endpoint.split('/').at(-1));
      return {
        number,
        title: `Issue ${number}`,
        body: 'Steps to reproduce',
        labels: [{ name: 'bug' }],
        html_url: `https://github.com/o/r/issues/${number}`,
      };
    });
    registerImportIssues({ startSpecCreation } as unknown as AgentManager);
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('counts both entries in a duplicate batch but starts spec creation only once', async () => {
    expect(await importIssues([7, 7])).toEqual({
      success: true,
      data: { success: true, imported: 2, failed: 0, errors: undefined, tasks: [] },
    });

    const specIds = readdirSync(specsDir);
    expect(specIds).toHaveLength(1);
    expect(startSpecCreation).toHaveBeenCalledExactlyOnceWith(
      specIds[0],
      projectDir,
      '# Issue 7\n\n**GitHub Issue:** [#7](https://github.com/o/r/issues/7)\n**Labels:** bug\n\n## Description\n\nSteps to reproduce',
      path.join(specsDir, specIds[0]),
      expect.objectContaining({ githubIssueNumber: 7, baseBranch: 'develop' })
    );
  });

  it('leaves an existing spec alone on a later import', async () => {
    await importIssues([7]);
    const [specId] = readdirSync(specsDir);
    const requirementsPath = path.join(specsDir, specId, AUTO_BUILD_PATHS.REQUIREMENTS);
    const editedRequirements = '{"task_description":"Edited locally","workflow_type":"feature"}';
    writeFileSync(requirementsPath, editedRequirements, 'utf-8');

    expect(await importIssues([7])).toMatchObject({
      success: true,
      data: { success: true, imported: 1, failed: 0 },
    });
    expect(readdirSync(specsDir)).toEqual([specId]);
    expect(readFileSync(requirementsPath, 'utf-8')).toBe(editedRequirements);
    expect(startSpecCreation).toHaveBeenCalledTimes(1);
  });

  it('creates a separate spec and starts creation for a distinct issue', async () => {
    expect(await importIssues([7, 8])).toMatchObject({
      success: true,
      data: { success: true, imported: 2, failed: 0 },
    });

    expect(readdirSync(specsDir)).toHaveLength(2);
    expect(startSpecCreation).toHaveBeenCalledTimes(2);
    expect(startSpecCreation.mock.calls.map(call => call[4])).toEqual([
      expect.objectContaining({ githubIssueNumber: 7 }),
      expect.objectContaining({ githubIssueNumber: 8 }),
    ]);
  });
});

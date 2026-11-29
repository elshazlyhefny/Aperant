/** zeenha fork: exercise the desktop QA evidence read through the preload bridge. */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ipcMain, ipcRenderer } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTaskAPI } from '../../../../preload/api/task-api';
import { IPC_CHANNELS } from '../../../../shared/constants';
import type { Project } from '../../../../shared/types';
import {
  computeVerificationConfigFingerprint,
  writeVerificationEvidence,
} from '../../../ai/orchestration/verification-evidence';
import { resolveVerificationView } from '../../../ai/orchestration/verification-facts';
import { resolveTaskBaseBranchAsync } from '../../../base-branch';
import { projectStore } from '../../../project-store';
import { getIsolatedGitEnv } from '../../../utils/git-env';
import { getTaskWorktreePath } from '../../../worktree-paths';
import { registerTaskVerificationEvidenceHandlers } from '../verification-evidence-handlers';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, ipcRenderer: { invoke: vi.fn() } }));
vi.mock('../../../project-store', () => ({ projectStore: { getProject: vi.fn() } }));
vi.mock('../../../base-branch', { spy: true });
vi.mock('../../../ai/orchestration/verification-facts', { spy: true });

const projectId = 'fixture-project';
const specId = '001-task';
const autoBuildPath = 'custom';
const settings = { mainBranch: 'main' };
const specPath = path.join(autoBuildPath, 'specs', specId);
let projectPath: string;
let read: ReturnType<typeof createTaskAPI>['getTaskVerificationEvidence'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...getIsolatedGitEnv(),
      GIT_OPTIONAL_LOCKS: '0',
      GIT_AUTHOR_NAME: 'Verification fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Verification fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
    },
  }).trim();
}

async function gitState(taskDir: string) {
  return {
    head: git(projectPath, 'rev-parse', 'HEAD'),
    refs: git(projectPath, 'for-each-ref'),
    worktrees: git(projectPath, 'worktree', 'list', '--porcelain'),
    checkouts: await Promise.all([projectPath, taskDir].map(async (dir) => ({
      status: git(dir, 'status', '--porcelain'),
      index: await readFile(path.resolve(dir, git(dir, 'rev-parse', '--git-path', 'index'))),
    }))),
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  projectPath = await realpath(await mkdtemp(path.join(os.tmpdir(), 'verification-evidence-ipc-')));
  vi.mocked(projectStore.getProject).mockImplementation((id) => id === projectId
    ? { id, path: projectPath, autoBuildPath, settings } as Project
    : undefined);
  registerTaskVerificationEvidenceHandlers();
  const [[channel, handler]] = vi.mocked(ipcMain.handle).mock.calls;
  vi.mocked(ipcRenderer.invoke).mockImplementation(async (name, ...args) => {
    expect(name).toBe(channel);
    return handler({} as Electron.IpcMainInvokeEvent, ...args);
  });
  read = createTaskAPI().getTaskVerificationEvidence;
});

afterEach(async () => {
  await rm(projectPath, { recursive: true, force: true });
});

describe('task verification evidence IPC', () => {
  it('registers one read channel and reads from the project when there is no worktree', async () => {
    const channel = IPC_CHANNELS.TASK_VERIFICATION_EVIDENCE_GET;
    expect(ipcMain.handle).toHaveBeenCalledExactlyOnceWith(channel, expect.any(Function));
    await expect(read(projectId, specId)).resolves.toEqual({
      success: true,
      data: { state: 'unavailable', reason: 'missing' },
    });
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(channel, projectId, specId);
    expect(resolveVerificationView).toHaveBeenCalledExactlyOnceWith({
      mainSpecDir: path.join(projectPath, specPath),
      worktreeSpecDir: undefined,
      taskDir: projectPath,
      projectPath,
      baseBranch: settings.mainBranch,
    });
    expect(await readdir(projectPath)).toEqual([]);
  });

  it('reads the worktree copy using the resolved task base without changing storage or Git state', async () => {
    const taskDir = getTaskWorktreePath(projectPath, specId);
    git(projectPath, 'init', '-q', '-b', 'release');
    await writeFile(path.join(projectPath, 'tracked.txt'), 'initial content\n');
    git(projectPath, 'add', 'tracked.txt');
    git(projectPath, 'commit', '-q', '--no-gpg-sign', '-m', 'initial');
    git(projectPath, 'worktree', 'add', '-q', '-b', 'task/001-task', taskDir);

    const mainSpecDir = path.join(projectPath, specPath);
    const worktreeSpecDir = path.join(taskDir, specPath);
    await Promise.all([mkdir(mainSpecDir, { recursive: true }), mkdir(worktreeSpecDir, { recursive: true })]);
    await writeFile(path.join(mainSpecDir, 'task_metadata.json'), JSON.stringify({ baseBranch: 'release' }));
    const configFingerprint = computeVerificationConfigFingerprint({ commands: [], baseBranch: 'release' });
    await writeVerificationEvidence([worktreeSpecDir], {
      state: 'skipped',
      schemaVersion: 1,
      runId: 'a3015839-1e01-4370-bbc8-d7de24bfc927',
      startedAt: '2026-11-28T12:00:00.000Z',
      finishedAt: '2026-11-28T12:00:01.000Z',
      taskHead: git(taskDir, 'rev-parse', 'HEAD'),
      configFingerprint,
      commandCount: 0,
    });
    const before = await gitState(taskDir);
    const evidence = path.join(worktreeSpecDir, 'verification_evidence.json');
    const contents = await readFile(evidence, 'utf8');

    await expect(read(projectId, specId)).resolves.toMatchObject({
      success: true,
      data: { state: 'skipped', reason: null, configFingerprint },
    });
    expect(resolveTaskBaseBranchAsync).toHaveBeenCalledExactlyOnceWith({
      project: { path: projectPath, autoBuildPath, settings },
      specId,
    });
    expect(resolveVerificationView).toHaveBeenCalledExactlyOnceWith({
      mainSpecDir,
      worktreeSpecDir,
      taskDir,
      projectPath,
      baseBranch: 'release',
    });
    expect(await readdir(mainSpecDir)).toEqual(['task_metadata.json']);
    expect(await readdir(worktreeSpecDir)).toEqual(['verification_evidence.json']);
    expect(await readFile(evidence, 'utf8')).toBe(contents);
    expect(await gitState(taskDir)).toEqual(before);
  });

  it.each(['', '  ', null, { id: projectId }])('rejects invalid project IDs: %j', async (id) => {
    await expect(read(id as string, specId)).resolves.toEqual({ success: false, error: 'Invalid task' });
    expect(projectStore.getProject).not.toHaveBeenCalled();
  });

  it.each(['', '../private-path', 'bad\\path', '\0', null, { id: specId }])('rejects invalid spec IDs: %j', async (id) => {
    await expect(read(projectId, id as string)).resolves.toEqual({ success: false, error: 'Invalid task' });
    expect(projectStore.getProject).not.toHaveBeenCalled();
  });

  it('does not resolve evidence for unknown projects', async () => {
    await expect(read('unknown', specId)).resolves.toEqual({ success: false, error: 'Project not found' });
    expect(resolveVerificationView).not.toHaveBeenCalled();
  });

  it('returns a fixed error if resolving evidence throws', async () => {
    vi.mocked(resolveVerificationView).mockRejectedValueOnce(new Error(`Could not access ${projectPath}`));
    await expect(read(projectId, specId)).resolves.toEqual({
      success: false,
      error: 'Could not read verification evidence',
    });
  });
});

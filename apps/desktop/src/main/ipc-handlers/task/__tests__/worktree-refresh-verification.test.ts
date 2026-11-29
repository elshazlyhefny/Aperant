/** zeenha fork: refreshing automated checks records evidence but never publishes. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../../../shared/constants';
import type { IPCResult, TaskStatus, WorktreeRefreshVerificationOptions, WorktreeRefreshVerificationResult } from '../../../../shared/types';
import {
  computeVerificationConfigFingerprint,
  createEvidenceRecordingGate,
  evidenceFromGateResult,
  readVerificationEvidence,
  writeVerificationEvidence,
} from '../../../ai/orchestration/verification-evidence';
import { runVerifyGate } from '../../../ai/orchestration/verify-gate';
import { commitPendingWork, createAzureDevOpsPR, createBitbucketPR, createMR, createPR, pushBranch } from '../../../ai/runners/github/pr-creator';
import { appLogPort } from '../../../log-port';
import { taskStateManager } from '../../../task-state-manager';
import { registerWorktreeHandlers } from '../worktree-handlers';
import { updateTaskStatusAfterPRCreation } from '../worktree-pr';

const { git, handlers, fixture } = vi.hoisted(() => ({
  git: vi.fn<(tool: string, args: string[], opts: { cwd: string }) => string>(),
  handlers: new Map<string, unknown>(),
  fixture: { projectPath: '', worktreePath: '', status: 'human_review' as TaskStatus, mainBranch: undefined as string | undefined },
}));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  type Callback = (error: Error | null, stdout: string, stderr: string) => void;
  const execFile = (tool: string, args: string[], opts: { cwd: string }, callback: Callback) => {
    try {
      callback(null, git(tool, args, opts), '');
    } catch (error) {
      callback(error as Error, '', '');
    }
  };
  return {
    ...actual,
    execFileSync: git,
    execFile: Object.assign(execFile, {
      [Symbol.for('nodejs.util.promisify.custom')]: async (tool: string, args: string[], opts: { cwd: string }) => ({
        stdout: git(tool, args, opts), stderr: '',
      }),
    }),
  };
});
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: unknown) => handlers.set(channel, handler), on: vi.fn() },
  BrowserWindow: class {},
  shell: { openPath: vi.fn() },
  app: { getPath: () => tmpdir(), isPackaged: false, on: vi.fn() },
}));
vi.mock('../shared', () => ({
  findTaskAndProject: (id: string) => id === taskId ? {
    task: { id, specId, title: 'Task title', status: fixture.status },
    project: { id: 'p1', path: fixture.projectPath, autoBuildPath, settings: { mainBranch: fixture.mainBranch } },
  } : {},
}));
vi.mock('../../../worktree-paths', () => ({
  findTaskWorktree: () => fixture.worktreePath || null,
  getTaskWorktreeDir: () => fixture.worktreePath,
}));
vi.mock('../../../cli-tool-manager', () => ({ getToolPath: (tool: string) => tool }));
vi.mock('../../../ai/runners/github/pr-creator', () => ({
  commitPendingWork: vi.fn(),
  createPR: vi.fn(),
  createMR: vi.fn(),
  createBitbucketPR: vi.fn(),
  createAzureDevOpsPR: vi.fn(),
  pushBranch: vi.fn(),
}));
vi.mock('../../../task-state-manager', () => ({ taskStateManager: { handleManualStatusChange: vi.fn() } }));
vi.mock('../worktree-pr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worktree-pr')>()),
  updateTaskStatusAfterPRCreation: vi.fn(),
}));
vi.mock('../../../ai/orchestration/verify-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../ai/orchestration/verify-gate')>()),
  runVerifyGate: vi.fn(),
}));
vi.mock('../../../ai/orchestration/verification-evidence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../ai/orchestration/verification-evidence')>();
  return { ...actual, createEvidenceRecordingGate: vi.fn(actual.createEvidenceRecordingGate) };
});

const taskId = 't1';
const specId = '001-x';
const autoBuildPath = 'custom-build';
const specDir = (checkout: string) => path.join(checkout, autoBuildPath, 'specs', specId);
const evidenceDirs = () => [specDir(fixture.worktreePath), specDir(fixture.projectPath)];
const commands = ['node -e "process.exit(0)"'];
const taskHead = 'a'.repeat(40);
const baseCommit = 'b'.repeat(40);
const passed = {
  status: 'passed', base: 'origin/release/next', baseMerged: false, notes: [],
  facts: {
    taskHead, baseCommit, testedTree: 'c'.repeat(40), baseRef: 'refs/remotes/origin/release/next',
    fetchedCommit: baseCommit, baseMode: 'fresh_contained', fallbackReason: null,
    fetchSucceeded: true, snapshot: true, dirtyAtRun: false,
  },
} satisfies Awaited<ReturnType<typeof runVerifyGate>>;

function configureChecks(verifyCommands: string[] = [`  ${commands[0]}  `]) {
  writeFileSync(path.join(fixture.projectPath, '.aperant.json'), JSON.stringify({ verifyCommands }));
}

function refresh(options?: WorktreeRefreshVerificationOptions, id = taskId) {
  type Handler = (event: unknown, id: string, options?: WorktreeRefreshVerificationOptions) => Promise<IPCResult<WorktreeRefreshVerificationResult>>;
  const handler = handlers.get(IPC_CHANNELS.TASK_WORKTREE_REFRESH_VERIFICATION) as Handler | undefined;
  if (!handler) throw new Error('Refresh verification handler was not registered');
  return handler({}, id, options);
}

describe('Refresh verification IPC', () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(path.join(tmpdir(), 'refresh-verification-'));
    fixture.projectPath = path.join(root, 'project');
    fixture.worktreePath = path.join(root, 'worktree');
    fixture.status = 'human_review';
    fixture.mainBranch = undefined;
    for (const dir of evidenceDirs()) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'qa_signoff.json'), '{"status":"approved"}');
    }
    git.mockReset().mockImplementation((_tool, args, { cwd }) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${cwd}\n`;
      if (args[0] === 'rev-parse' && ['HEAD^{commit}', 'master'].includes(args.at(-1) ?? '')) return `${taskHead}\n`;
      throw new Error('Unexpected git command');
    });
    vi.mocked(commitPendingWork).mockReset().mockResolvedValue(null);
    vi.mocked(runVerifyGate).mockReset().mockResolvedValue(passed);
    handlers.clear();
    registerWorktreeHandlers(() => null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
    for (const forbiddenCall of [pushBranch, createPR, createMR, createBitbucketPR, createAzureDevOpsPR,
      updateTaskStatusAfterPRCreation, taskStateManager.handleManualStatusChange]) {
      expect(forbiddenCall).not.toHaveBeenCalled();
    }
    expect(git.mock.calls.every(([, , opts]) => opts.cwd === fixture.worktreePath)).toBe(true);
  });

  it('returns not_configured without running git or verification', async () => {
    configureChecks([' ']);
    expect((await refresh()).data).toEqual({ state: 'not_configured' });
    expect(git).not.toHaveBeenCalled();
    expect(commitPendingWork).not.toHaveBeenCalled();
    expect(runVerifyGate).not.toHaveBeenCalled();
  });

  it.each(['queue', 'in_progress', 'ai_review'] as const)('returns busy without running git for a task in %s', async (status) => {
    configureChecks();
    fixture.status = status;
    expect((await refresh()).data).toEqual({ state: 'busy' });
    expect(git).not.toHaveBeenCalled();
    expect(commitPendingWork).not.toHaveBeenCalled();
    expect(runVerifyGate).not.toHaveBeenCalled();
  });

  it('runs only one refresh per task and releases the lock afterward', async () => {
    configureChecks();
    let finishCommit!: (value: null) => void;
    const pendingCommit = new Promise<null>((resolve) => { finishCommit = resolve; });
    let signalCommitStarted!: () => void;
    const commitStarted = new Promise<void>((resolve) => { signalCommitStarted = resolve; });
    vi.mocked(commitPendingWork).mockImplementationOnce(() => {
      signalCommitStarted();
      return pendingCommit;
    });
    const first = refresh();
    await Promise.race([commitStarted, first]);
    const commandsStarted = git.mock.calls.length;
    try {
      expect((await refresh()).data).toEqual({ state: 'busy' });
      expect(git).toHaveBeenCalledTimes(commandsStarted);
    } finally {
      finishCommit(null);
      await first;
    }
    expect(commitPendingWork).toHaveBeenCalledTimes(1);
    expect((await refresh()).data?.state).toBe('verified_fresh');
  });

  it.each([
    { targetBranch: 'origin/release/next', mainBranch: 'elsewhere', metadata: 'origin/zeenha', baseBranch: 'release/next' },
    { targetBranch: undefined, mainBranch: 'elsewhere', metadata: 'origin/zeenha', baseBranch: 'zeenha' },
    { targetBranch: undefined, mainBranch: 'origin/develop', metadata: undefined, baseBranch: 'develop' },
    { targetBranch: undefined, mainBranch: undefined, metadata: undefined, baseBranch: 'master' },
  ])('records fresh evidence in both copies using $baseBranch without publishing', async ({ targetBranch, mainBranch, metadata, baseBranch }) => {
    configureChecks();
    fixture.mainBranch = mainBranch;
    if (metadata) {
      writeFileSync(path.join(specDir(fixture.projectPath), 'task_metadata.json'), JSON.stringify({ baseBranch: metadata }));
    }
    const warn = vi.spyOn(appLogPort, 'warn').mockImplementation(() => {});
    const configFingerprint = computeVerificationConfigFingerprint({ commands, baseBranch });

    const result = await refresh({ targetBranch });

    expect(result).toMatchObject({ success: true, data: { state: 'verified_fresh' } });
    expect(commitPendingWork).toHaveBeenCalledWith(fixture.worktreePath, 'git', 'Task title');
    expect(runVerifyGate).toHaveBeenCalledWith({ worktreePath: fixture.worktreePath, projectPath: fixture.projectPath, baseBranch, commands, signal: undefined });
    expect(createEvidenceRecordingGate).toHaveBeenCalledWith(expect.any(Function), {
      specDirs: evidenceDirs(), configFingerprint, commandCount: 1, readTaskHead: expect.any(Function), log: expect.any(Function),
    });
    const recordingOptions = vi.mocked(createEvidenceRecordingGate).mock.calls[0][1];
    expect(await recordingOptions.readTaskHead()).toBe(taskHead);
    recordingOptions.log('Could not record verification evidence.');
    expect(warn).toHaveBeenCalledWith('[RefreshVerification] Could not record verification evidence.');
    for (const dir of evidenceDirs()) {
      expect(await readVerificationEvidence(dir)).toMatchObject({ kind: 'ok', record: { state: 'passed', taskHead, configFingerprint } });
      expect(readFileSync(path.join(dir, 'qa_signoff.json'), 'utf8')).toBe('{"status":"approved"}');
    }
  });

  it('does not accept an old passed record if the new writes fail', async () => {
    configureChecks();
    const startedAt = '2020-01-01T00:00:00.000Z';
    const record = evidenceFromGateResult(passed, {
      runId: randomUUID(), startedAt, finishedAt: startedAt, taskHead,
      commandCount: 1, configFingerprint: computeVerificationConfigFingerprint({ commands, baseBranch: 'master' }),
    });
    if (!record) throw new Error('Passed verification fixture must be recordable');
    await writeVerificationEvidence(evidenceDirs(), record);
    const { createEvidenceRecordingGate: actualRecorder } = await vi.importActual<typeof import('../../../ai/orchestration/verification-evidence')>(
      '../../../ai/orchestration/verification-evidence',
    );
    vi.spyOn(appLogPort, 'warn').mockImplementation(() => {});
    vi.mocked(createEvidenceRecordingGate).mockImplementationOnce((gate, opts) => actualRecorder(gate, {
      ...opts,
      write: async () => evidenceDirs().map((specDir) => ({ specDir, success: false })),
    }));

    expect((await refresh()).data?.state).toBe('error');
    expect(runVerifyGate).toHaveBeenCalledTimes(1);
    for (const dir of evidenceDirs()) {
      expect(await readVerificationEvidence(dir)).toEqual({ kind: 'ok', record });
    }
  });

  it('refuses invalid inputs without touching git', async () => {
    configureChecks();
    expect((await refresh(undefined, 'missing')).data?.state).toBe('error');
    expect((await refresh({ targetBranch: '--bad-ref' })).data?.state).toBe('error');
    fixture.worktreePath = '';
    expect((await refresh()).data?.state).toBe('error');
    rmSync(specDir(fixture.projectPath), { recursive: true });
    expect((await refresh()).data?.state).toBe('error');
    expect(git).not.toHaveBeenCalled();
  });

  it('does not commit if a broken worktree resolves to the project checkout', async () => {
    configureChecks();
    git.mockReturnValueOnce(`${fixture.projectPath}\n`);
    expect((await refresh()).data?.state).toBe('error');
    expect(commitPendingWork).not.toHaveBeenCalled();
    expect(runVerifyGate).not.toHaveBeenCalled();
  });

  it('stops after a commit error and does not return its output', async () => {
    configureChecks();
    vi.mocked(commitPendingWork).mockResolvedValueOnce(`commit hook failed in ${fixture.worktreePath}`);
    expect((await refresh()).data).toEqual({ state: 'error', description: 'Could not commit pending work before refreshing verification' });
    expect(runVerifyGate).not.toHaveBeenCalled();
  });

  it('returns a generic error on an exception and releases the lock', async () => {
    configureChecks();
    vi.mocked(runVerifyGate).mockRejectedValueOnce(new Error(`unexpected output in ${fixture.worktreePath}`));
    expect((await refresh()).data).toEqual({ state: 'error', description: 'Failed to refresh verification' });
    expect((await refresh()).data?.state).toBe('verified_fresh');
  });
});

/** zeenha fork: both single and bulk Create PR must use the project's verification evidence. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../../../shared/constants';
import type { IPCResult, WorktreeCreatePROptions, WorktreeCreatePRResult } from '../../../../shared/types';
import {
  computeVerificationConfigFingerprint,
  readVerificationEvidence,
  selectEvidenceCopy,
} from '../../../ai/orchestration/verification-evidence';
import { createPR } from '../../../ai/runners/github/pr-creator';
import { taskStateManager } from '../../../task-state-manager';
import { registerWorktreeHandlers } from '../worktree-handlers';
import { updateTaskStatusAfterPRCreation } from '../worktree-pr';

const handlers = vi.hoisted(() => new Map<string, unknown>());
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: unknown) => handlers.set(channel, handler), on: vi.fn() },
  BrowserWindow: class {},
  shell: { openPath: vi.fn() },
  app: { getPath: () => tmpdir(), isPackaged: false, on: vi.fn() },
}));

const refs = vi.hoisted(() => ({ projectPath: '', worktreePath: '' }));
const autoBuildPath = 'custom-build';
const specId = '001-x';
// zeenha fork: the completion rule has its own tests (completion-gate.test.ts).
vi.mock('../completion-gate', async (original) => ({
  ...(await original<typeof import('../completion-gate')>()),
  findCompletionGaps: () => null,
}));
vi.mock('../shared', () => ({
  findTaskAndProject: () => ({
    task: { id: 't1', specId, title: 'Task title', status: 'human_review' },
    project: { id: 'p1', path: refs.projectPath, autoBuildPath, settings: { mainBranch: 'main' } },
  }),
}));
vi.mock('../../../worktree-paths', () => ({
  findTaskWorktree: () => refs.worktreePath,
  getTaskWorktreeDir: () => refs.worktreePath,
}));
vi.mock('../../../cli-tool-manager', () => ({ getToolPath: (tool: string) => tool }));
vi.mock('../../../ai/runners/github/pr-creator', () => ({ createPR: vi.fn() }));
vi.mock('../../gitlab/utils', () => ({ getGitLabConfig: async () => null }));
vi.mock('../../bitbucket/utils', () => ({ getBitbucketConfig: async () => null }));
vi.mock('../../azuredevops/utils', () => ({ getAzureDevOpsConfig: async () => null }));
vi.mock('../../../task-state-manager', () => ({ taskStateManager: { handleManualStatusChange: vi.fn() } }));
vi.mock('../../../utils/roadmap-utils', () => ({ updateRoadmapFeatureOutcome: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../worktree-pr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worktree-pr')>()),
  updateTaskStatusAfterPRCreation: vi.fn(),
}));
vi.mock('../../../ai/orchestration/verification-evidence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../ai/orchestration/verification-evidence')>();
  return {
    ...actual,
    readVerificationEvidence: vi.fn(),
    selectEvidenceCopy: vi.fn(actual.selectEvidenceCopy),
  };
});

type CreatePRHandler = (
  event: unknown,
  taskId: string,
  options?: WorktreeCreatePROptions,
) => Promise<IPCResult<WorktreeCreatePRResult>>;
const specDir = (checkout: string) => path.join(checkout, autoBuildPath, 'specs', specId);
const commands = ['node -e "process.exit(0)"'];

function configureChecks() {
  writeFileSync(path.join(refs.projectPath, '.aperant.json'), JSON.stringify({
    verifyCommands: commands.map((command) => `  ${command}  `),
  }));
}

function invokeCreatePR(options?: WorktreeCreatePROptions) {
  const handler = handlers.get(IPC_CHANNELS.TASK_WORKTREE_CREATE_PR) as CreatePRHandler | undefined;
  if (!handler) throw new Error('TASK_WORKTREE_CREATE_PR handler was not registered');
  return handler({}, 't1', options);
}

describe('Create PR verification IPC', () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createPR).mockReset().mockResolvedValue({ success: true });
    vi.mocked(readVerificationEvidence).mockReset().mockResolvedValue({ kind: 'missing' });
    root = mkdtempSync(path.join(tmpdir(), 'create-pr-verification-'));
    refs.projectPath = path.join(root, 'project');
    refs.worktreePath = path.join(root, 'worktree');
    mkdirSync(specDir(refs.projectPath), { recursive: true });
    mkdirSync(specDir(refs.worktreePath), { recursive: true });
    writeFileSync(path.join(specDir(refs.projectPath), 'task_metadata.json'), JSON.stringify({
      baseBranch: 'origin/zeenha',
    }));
    handlers.clear();
    registerWorktreeHandlers(() => null);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('does not read evidence without commands and reports that checks are unconfigured on success', async () => {
    const prUrl = 'https://github.com/owner/repo/pull/7';
    vi.mocked(createPR).mockResolvedValueOnce({ success: true, prUrl });

    const result = await invokeCreatePR();

    expect(readVerificationEvidence).not.toHaveBeenCalled();
    expect(createPR).toHaveBeenCalledWith(expect.objectContaining({ verification: { configured: false } }));
    expect(result).toMatchObject({ success: true, data: { success: true, prUrl, automatedChecksConfigured: false } });
    expect(updateTaskStatusAfterPRCreation).toHaveBeenCalledTimes(1);
  });

  it('reports unconfigured checks even when the runner failure omits the notice', async () => {
    vi.mocked(createPR).mockResolvedValueOnce({ success: false, errorCode: 'GH_FAILED', error: 'Failed to open PR' });

    const result = await invokeCreatePR();

    expect(result).toMatchObject({ success: false, data: { errorCode: 'GH_FAILED', automatedChecksConfigured: false } });
    expect(updateTaskStatusAfterPRCreation).not.toHaveBeenCalled();
  });

  it.each([
    { targetBranch: undefined, baseBranch: 'zeenha' },
    { targetBranch: 'origin/release/next', baseBranch: 'release/next' },
  ])('selects the evidence from both spec dirs and fingerprints $baseBranch', async ({ targetBranch, baseBranch }) => {
    configureChecks();
    const worktreeRead = { kind: 'missing' } as const;
    const mainRead = { kind: 'corrupt' } as const;
    vi.mocked(readVerificationEvidence).mockResolvedValueOnce(worktreeRead).mockResolvedValueOnce(mainRead);

    const result = await invokeCreatePR(targetBranch ? { targetBranch } : undefined);

    expect(readVerificationEvidence).toHaveBeenCalledTimes(2);
    expect(readVerificationEvidence).toHaveBeenNthCalledWith(1, specDir(refs.worktreePath));
    expect(readVerificationEvidence).toHaveBeenNthCalledWith(2, specDir(refs.projectPath));
    expect(selectEvidenceCopy).toHaveBeenCalledWith(worktreeRead, mainRead);
    expect(createPR).toHaveBeenCalledWith(expect.objectContaining({
      baseBranch,
      verification: {
        configured: true,
        evidence: mainRead,
        configFingerprint: computeVerificationConfigFingerprint({ commands, baseBranch }),
      },
    }));
    expect(result.data).not.toHaveProperty('automatedChecksConfigured');
  });

  it('returns the verification refusal without updating task status', async () => {
    configureChecks();
    const verification = { reason: 'tree_changed', recordTree: 'a'.repeat(40), candidateTree: 'b'.repeat(40) } as const;
    const error = 'Nothing was pushed. Use Refresh verification, then retry Create PR.';
    vi.mocked(createPR).mockResolvedValueOnce({
      success: false,
      error,
      errorCode: 'VERIFICATION_MISMATCH',
      verification,
      automatedChecksConfigured: true,
    });

    const result = await invokeCreatePR();

    expect(result).toEqual({
      success: false,
      error,
      data: { success: false, error, errorCode: 'VERIFICATION_MISMATCH', verification, automatedChecksConfigured: true },
    });
    expect(updateTaskStatusAfterPRCreation).not.toHaveBeenCalled();
    expect(taskStateManager.handleManualStatusChange).not.toHaveBeenCalled();
  });
});

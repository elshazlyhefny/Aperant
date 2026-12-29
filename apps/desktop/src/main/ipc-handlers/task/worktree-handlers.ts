import { ipcMain, BrowserWindow } from 'electron';
import { IPC_CHANNELS, AUTO_BUILD_PATHS, getSpecsDir } from '../../../shared/constants';
import type { IPCResult, WorktreeStatus, WorktreeDiff, WorktreeDiffFile, WorktreeMergeResult, WorktreeDiscardResult, WorktreeListResult, WorktreeListItem, WorktreeCreatePROptions, WorktreeCreatePRResult, WorktreeCreatePRErrorCode, WorktreeRefreshVerificationOptions, WorktreeRefreshVerificationResult } from '../../../shared/types';
import path from 'path';
import { existsSync, statSync, readFileSync, realpathSync, promises as fsPromises } from 'fs';
import { execFileSync, execFile } from 'child_process';
import { projectStore } from '../../project-store';

import { MergeOrchestrator } from '../../ai/merge/orchestrator';
import { pruneFinishedTask } from '../../ai/merge/file-evolution';
import { classifyRefreshVerification } from '../../ai/orchestration/create-pr-verification';
import {
  computeVerificationConfigFingerprint,
  createEvidenceRecordingGate,
  filterVerifyCommands,
  readVerificationEvidence,
  selectEvidenceCopy,
} from '../../ai/orchestration/verification-evidence';
import { readTaskHead } from '../../ai/orchestration/verification-facts';
import { runVerifyGate } from '../../ai/orchestration/verify-gate';
import {
  commitPendingWork,
  createPR,
  createMR,
  createBitbucketPR,
  createAzureDevOpsPR,
  suggestPRTitleForWorktree,
  commitsBehindBase,
  type CreatePRConfig,
} from '../../ai/runners/github/pr-creator';
import { readProjectRepoConfig } from '../../ai/worktree/project-repo-config';
import { capPRTitle } from '../../../shared/utils/pr-title';
import { clearCompletionRecord, describeCompletionGaps, findCompletionGaps } from './completion-gate';
import { statusAfterPullRequest } from '../../../shared/utils/pull-request-status';
import { findTaskAndProject } from './shared';
import { updateRoadmapFeatureOutcome } from '../../utils/roadmap-utils';
import { getToolPath } from '../../cli-tool-manager';
import { promisify } from 'util';
import {
  getTaskWorktreeDir,
  findTaskWorktree,
} from '../../worktree-paths';
import { updateTaskStatusAfterPRCreation, originMatchesInstance, MAX_PR_TITLE_LENGTH, PRINTABLE_CHARS_REGEX } from './worktree-pr';
import { getGitLabConfig } from '../gitlab/utils';
import { getBitbucketConfig } from '../bitbucket/utils';
import { azureDevOpsRemoteMatchesConfig, getAzureDevOpsConfig } from '../azuredevops/utils';
import { getIsolatedGitEnv, refreshGitIndex } from '../../utils/git-isolation';
import { appLogPort } from '../../log-port';
import { cleanupWorktree } from '../../utils/worktree-cleanup';
import { taskStateManager } from '../../task-state-manager';
import { handleWorktreeMerge } from './worktree-merge';
import {
  isGitWorkTree,
  getWorktreeNumstat,
  parseNumstat,
  summarizeNumstat,
  GIT_BRANCH_REGEX
} from './worktree-git-utils';
import { detectTrunkBranch, normalizeBranchName, resolveTaskBaseBranch, resolveTaskBaseBranchAsync, resolveTaskBaseBranchWithSource } from '../../base-branch';

const execFileAsync = promisify(execFile);
const refreshInFlight = new Set<string>();

export { GIT_BRANCH_REGEX } from './worktree-git-utils';

/**
 * Validates a detected branch name and returns the safe branch to delete.
 *
 * Why `auto-claude/` prefix is considered safe:
 * - All task worktrees use branches named `auto-claude/{specId}`
 * - This pattern is controlled by Auto-Claude, not user input
 * - If detected branch matches this pattern, it's a valid task branch
 * - If it doesn't match (e.g., `main`, `develop`, `feature/xxx`), it's likely
 *   the main project's branch being incorrectly detected from a corrupted worktree
 *
 * Issue #1479: When cleaning up a corrupted worktree, git rev-parse walks up
 * to the main project and returns its current branch instead of the worktree's branch.
 * This could cause deletion of the wrong branch.
 */
export function validateWorktreeBranch(
  detectedBranch: string | null,
  expectedBranch: string
): { branchToDelete: string; usedFallback: boolean; reason: string } {
  // If detection failed, use expected pattern
  if (detectedBranch === null) {
    return {
      branchToDelete: expectedBranch,
      usedFallback: true,
      reason: 'detection_failed',
    };
  }

  // Exact match - ideal case
  if (detectedBranch === expectedBranch) {
    return {
      branchToDelete: detectedBranch,
      usedFallback: false,
      reason: 'exact_match',
    };
  }

  // Matches auto-claude pattern with valid specId (not just "auto-claude/")
  // The specId must be non-empty for this to be a valid task branch
  if (detectedBranch.startsWith('auto-claude/') && detectedBranch.length > 'auto-claude/'.length) {
    return {
      branchToDelete: detectedBranch,
      usedFallback: false,
      reason: 'pattern_match',
    };
  }

  // Detected branch doesn't match expected pattern - use fallback
  // This is the critical security fix for issue #1479
  return {
    branchToDelete: expectedBranch,
    usedFallback: true,
    reason: 'invalid_pattern',
  };
}

/**
 * zeenha fork: subtask counts from the first readable implementation_plan.json
 * among `specDirs` (the worktree's copy first: the coder updates that one).
 * Undefined when no plan has subtasks.
 */
export function readSubtaskProgress(specDirs: string[]): { completed: number; total: number } | undefined {
  for (const dir of specDirs) {
    try {
      const plan = JSON.parse(readFileSync(path.join(dir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN), 'utf-8'));
      const subtasks = (Array.isArray(plan?.phases) ? plan.phases : []).flatMap(
        (phase: { subtasks?: unknown }) => (Array.isArray(phase?.subtasks) ? phase.subtasks : [])
      ) as Array<{ status?: unknown }>;
      if (subtasks.length === 0) continue;
      return { completed: subtasks.filter((s) => s?.status === 'completed').length, total: subtasks.length };
    } catch {
      // missing or unreadable: try the next copy
    }
  }
  return undefined;
}


/**
 * Create a Pull Request from the worktree branch
 * Pushes the branch to origin and creates a GitHub PR using gh CLI,
 * or a GitLab merge request when the project's GitLab instance is its origin.
 * zeenha fork: a function of its own, so a finished task can open its PR without a click
 * (auto-pull-request.ts).
 */
export async function createTaskPullRequest(
  taskId: string,
  options?: WorktreeCreatePROptions
): Promise<IPCResult<WorktreeCreatePRResult>> {
  const isDebugMode = process.env.DEBUG === 'true' || process.env.NODE_ENV === 'development';
  const debug = (...args: unknown[]) => {
    if (isDebugMode) {
      console.warn('[CREATE_PR DEBUG]', ...args);
    }
  };

  // zeenha fork: report when a project relies on human approval alone, even
  // if the runner fails after branch preparation and omits the notice.
  let checksNotice: { automatedChecksConfigured?: false } = {};

  // zeenha fork: top-level success/error stay as before; the code and
  // structured details ride in data so callers need not parse the message.
  const fail = (
    errorCode: WorktreeCreatePRErrorCode,
    error: string,
    extras?: Pick<WorktreeCreatePRResult, 'conflictFiles' | 'verification' | 'automatedChecksConfigured'>
  ): IPCResult<WorktreeCreatePRResult> => ({
    success: false,
    error,
    data: { success: false, error, errorCode, ...checksNotice, ...extras }
  });

  try {
    debug('Handler called with taskId:', taskId, 'options:', options);

    const { task, project } = findTaskAndProject(taskId);
    if (!task || !project) {
      debug('Task or project not found');
      return fail('TASK_NOT_FOUND', 'Task not found');
    }

    debug('Found task:', task.specId, 'project:', project.path);

    const specDir = path.join(project.path, project.autoBuildPath || '.auto-claude', 'specs', task.specId);

    // Use EAFP pattern - try to read specDir and catch ENOENT
    try {
      statSync(specDir);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        debug('Spec directory not found:', specDir);
        return fail('SPEC_DIR_NOT_FOUND', 'Spec directory not found');
      }
      throw err; // Re-throw unexpected errors
    }

    // Check worktree exists before creating PR
    const worktreePath = findTaskWorktree(project.path, task.specId);
    if (!worktreePath) {
      debug('No worktree found for spec:', task.specId);
      return fail('NO_WORKTREE', 'No worktree found for this task');
    }
    debug('Worktree path:', worktreePath);

    // zeenha fork: covers the button, the bulk dialog and the automatic pull request.
    const gaps = findCompletionGaps(task, project);
    if (gaps) return fail('TASK_INCOMPLETE', describeCompletionGaps(gaps));

    // Validate options
    if (options?.targetBranch && !GIT_BRANCH_REGEX.test(options.targetBranch)) {
      return fail('INVALID_TARGET_BRANCH', 'Invalid target branch name');
    }
    if (options?.title) {
      if (options.title.length > MAX_PR_TITLE_LENGTH) {
        return fail('INVALID_TITLE_LENGTH', `PR title exceeds maximum length of ${MAX_PR_TITLE_LENGTH} characters`);
      }
      if (!PRINTABLE_CHARS_REGEX.test(options.title)) {
        return fail('INVALID_TITLE_CHARS', 'PR title contains invalid characters');
      }
    }

    // Determine base branch and branch name
    const baseBranch = resolveTaskBaseBranch({ project, specId: task.specId, override: options?.targetBranch });
    const branchName = `auto-claude/${task.specId}`;

    // zeenha fork: use the project's commands and the resolved PR target to
    // bind verification to the same configuration for every forge.
    const worktreeSpecDir = path.join(worktreePath, project.autoBuildPath || '.auto-claude', 'specs', task.specId);
    const commands = filterVerifyCommands(readProjectRepoConfig(project.path).verifyCommands);
    let verification: NonNullable<CreatePRConfig['verification']>;
    if (commands.length === 0) {
      verification = { configured: false };
      checksNotice = { automatedChecksConfigured: false };
    } else {
      const [worktreeRead, mainRead] = await Promise.all([
        readVerificationEvidence(worktreeSpecDir),
        readVerificationEvidence(specDir),
      ]);
      verification = {
        configured: true,
        evidence: selectEvidenceCopy(worktreeRead, mainRead),
        configFingerprint: computeVerificationConfigFingerprint({ commands, baseBranch }),
      };
    }

    // zeenha fork: no title sent (the bulk dialog) -> createPR asks the model
    // once the pending work is committed, then falls back to the task title.
    // It used to be `auto-claude: <specId>`.
    const typedTitle = options?.title || undefined;
    // The task title is often the spec's whole first line (200+ chars), so it
    // is capped to its first sentence / lead clause (≤ 100, shared/utils/pr-title).
    const fallbackTitle = capPRTitle(task.title) || `auto-claude: ${task.specId}`;

    debug('Using base branch for PR:', baseBranch);

    // Get tool paths
    const gitPath = getToolPath('git');

    // zeenha fork: open a GitLab merge request only when GitLab is configured
    // AND origin is on that instance's host. A project may keep GitLab
    // configured for issues while its origin lives on GitHub; that stays a gh PR.
    // Bitbucket works the same way and is checked first.
    let gitlabConfig = await getGitLabConfig(project);
    let bitbucketConfig = await getBitbucketConfig(project);
    let azureDevOpsConfig = await getAzureDevOpsConfig(project);
    if (gitlabConfig || bitbucketConfig || azureDevOpsConfig) {
      let originUrl = '';
      try {
        const { stdout } = await promisify(execFile)(gitPath, ['remote', 'get-url', 'origin'], {
          cwd: project.path,
          timeout: 10000,
        });
        originUrl = String(stdout).trim();
      } catch (err) {
        debug('Could not read origin URL; using GitHub:', err);
      }
      if (!originUrl || !bitbucketConfig || !originMatchesInstance(originUrl, 'https://bitbucket.org')) {
        bitbucketConfig = null;
      }
      if (!originUrl || !azureDevOpsConfig || !azureDevOpsRemoteMatchesConfig(originUrl, azureDevOpsConfig)) {
        azureDevOpsConfig = null;
      }
      if (!originUrl || !gitlabConfig || !originMatchesInstance(originUrl, gitlabConfig.instanceUrl)) {
        gitlabConfig = null;
      }
    }

    const prConfig = {
      projectDir: project.path,
      worktreePath,
      specId: task.specId,
      branchName,
      baseBranch,
      title: typedTitle,
      fallbackTitle,
      taskTitle: task.title ?? '',
      draft: options?.draft,
      gitPath,
      subtaskProgress: readSubtaskProgress([worktreeSpecDir, specDir]),
      verification,
    };

    debug('Creating PR via TypeScript runner:', { branchName, baseBranch, typedTitle, gitlab: !!gitlabConfig, bitbucket: !!bitbucketConfig, azureDevOps: !!azureDevOpsConfig });

    // Run the TypeScript PR/MR creator
    const result = azureDevOpsConfig
      ? await createAzureDevOpsPR({ ...prConfig, azureDevOps: azureDevOpsConfig })
      : bitbucketConfig
      ? await createBitbucketPR({ ...prConfig, bitbucket: bitbucketConfig })
      : gitlabConfig
      ? await createMR({ ...prConfig, gitlab: gitlabConfig })
      : await createPR({ ...prConfig, ghPath: getToolPath('gh') });

    debug('PR creation result:', result);

    // zeenha fork: an existing PR for this task's own branch is still this
    // task's PR (a lost reply on the first attempt, or Create PR again after
    // the merge queue sent it back). Record it, or the task stays in Human
    // Review with no link and every later click only says "already exists".
    if (result.success && result.prUrl) {
      // Update task status after successful PR creation
      await updateTaskStatusAfterPRCreation(
        specDir,
        worktreePath,
        result.prUrl,
        project.autoBuildPath,
        task.specId,
        debug
      );

      // zeenha fork: tell the task's state machine too. The plan file now says
      // `done`, but the in-memory actor stayed in human_review, so it kept
      // writing xstateState "human_review" next to status "done" and, until the
      // next restart, still accepted "resume" on a task whose PR was open.
      try {
        const withPr = { ...task, metadata: { ...task.metadata, prUrl: result.prUrl } };
          taskStateManager.handleManualStatusChange(taskId, statusAfterPullRequest(result.prUrl), withPr, project);
      } catch (err) {
        debug('Failed to move the task state machine to done after PR creation:', err);
      }

      // Update linked roadmap feature
      if (project.path && task.specId) {
        const roadmapFile = path.join(project.path, AUTO_BUILD_PATHS.ROADMAP_DIR, AUTO_BUILD_PATHS.ROADMAP_FILE);
        updateRoadmapFeatureOutcome(roadmapFile, [task.specId], 'completed', '[PR_CREATE]').catch((err) => {
          debug('Failed to update roadmap feature after PR creation:', err);
        });
      }
    } else if (result.alreadyExists) {
      debug('PR already exists but its URL could not be read; task status unchanged');
    }

    if (result.success) {
      return {
        success: true,
        data: {
          success: true,
          prUrl: result.prUrl,
          alreadyExists: result.alreadyExists,
          ...checksNotice,
        }
      };
    }

    const { conflictFiles, verification: verificationDetails, automatedChecksConfigured } = result;
    return fail(result.errorCode ?? 'UNKNOWN', result.error || 'Failed to create PR', {
      ...(conflictFiles ? { conflictFiles } : {}),
      ...(verificationDetails ? { verification: verificationDetails } : {}),
      ...(automatedChecksConfigured !== undefined ? { automatedChecksConfigured } : {}),
    });
  } catch (error) {
    console.error('[CREATE_PR] Exception in handler:', error);
    return fail('UNKNOWN', error instanceof Error ? error.message : 'Failed to create PR');
  }
}

/**
 * Register worktree management handlers
 */
export function registerWorktreeHandlers(
  getMainWindow: () => BrowserWindow | null
): void {
  /**
   * Get the worktree status for a task
   * Per-spec architecture: Each spec has its own worktree at .auto-claude/worktrees/tasks/{spec-name}/
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_STATUS,
    async (_, taskId: string): Promise<IPCResult<WorktreeStatus>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        // Find worktree at .auto-claude/worktrees/tasks/{spec-name}/
        const worktreePath = findTaskWorktree(project.path, task.specId);

        if (!worktreePath) {
          return {
            success: true,
            data: { exists: false }
          };
        }

        // Get branch info from git
        try {
          // zeenha fork: async git calls, run in parallel, so the main thread is not blocked.
          // Worktree branch (a failure falls through to the catch below), the user's current
          // branch in the main project (where changes will merge INTO; failure ignored, might be
          // detached HEAD), and the base branch using the fallback chain:
          // 1. Task metadata baseBranch, 2. Project settings mainBranch, 3. main/master detection
          const gitCalls = [
            execFileAsync(getToolPath('git'), ['rev-parse', '--abbrev-ref', 'HEAD'], {
              cwd: worktreePath,
              encoding: 'utf-8'
            }).then(({ stdout }) => stdout.trim()),
            execFileAsync(getToolPath('git'), ['rev-parse', '--abbrev-ref', 'HEAD'], {
              cwd: project.path,
              encoding: 'utf-8'
            }).then(({ stdout }) => stdout.trim() as string | undefined)
              .catch(() => undefined),
            resolveTaskBaseBranchAsync({ project, specId: task.specId })
          ] as const;
          // zeenha fork: let every git call finish before answering, also when the
          // worktree call fails first. Promise.all alone would return while git is
          // still running in the project folder, and on Windows a running process
          // keeps its working directory from being moved or deleted.
          await Promise.allSettled(gitCalls);
          const [branch, currentProjectBranch, baseBranch] = await Promise.all(gitCalls);

          // Commit count (cross-platform - no shell syntax) and diff stats in parallel.
          // Use working-tree diff against baseBranch to capture ALL changes
          // (both committed and uncommitted). This ensures the UI shows file stats
          // even when the agent hasn't committed its work yet.
          const [commitCount, { filesChanged, additions, deletions }] = await Promise.all([
            execFileAsync(getToolPath('git'), ['rev-list', '--count', `${baseBranch}..HEAD`], {
              cwd: worktreePath,
              encoding: 'utf-8'
            }).then(({ stdout }) => parseInt(stdout.trim(), 10) || 0)
              .catch(() => 0),
            getWorktreeNumstat(worktreePath, baseBranch)
              .then((numstat) => summarizeNumstat(parseNumstat(numstat)))
              .catch(() => ({ filesChanged: 0, additions: 0, deletions: 0 }))
          ]);

          return {
            success: true,
            data: {
              exists: true,
              worktreePath,
              branch,
              baseBranch,
              currentProjectBranch,
              commitCount,
              filesChanged,
              additions,
              deletions
            }
          };
        } catch (gitError) {
          console.error('Git error getting worktree status:', gitError);
          return {
            success: true,
            data: { exists: true, worktreePath }
          };
        }
      } catch (error) {
        console.error('Failed to get worktree status:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to get worktree status'
        };
      }
    }
  );

  /**
   * Get the diff for a task's worktree
   * Per-spec architecture: Each spec has its own worktree at .auto-claude/worktrees/tasks/{spec-name}/
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_DIFF,
    async (_, taskId: string): Promise<IPCResult<WorktreeDiff>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        // Find worktree at .auto-claude/worktrees/tasks/{spec-name}/
        const worktreePath = findTaskWorktree(project.path, task.specId);

        if (!worktreePath) {
          return { success: false, error: 'No worktree found for this task' };
        }

        // Get base branch using proper fallback chain:
        // 1. Task metadata baseBranch, 2. Project settings mainBranch, 3. main/master detection
        // Note: We do NOT use current HEAD as that may be a feature branch
        const baseBranch = await resolveTaskBaseBranchAsync({ project, specId: task.specId });

        // Get the diff with file stats
        const files: WorktreeDiffFile[] = [];

        // Use working-tree diff against baseBranch to capture ALL changes
        // (both committed and uncommitted). This ensures the diff view shows
        // file changes even when the agent hasn't committed its work yet.
        // zeenha fork: collect asynchronously and let Git failures reach the IPC catch
        // instead of presenting them as a successful empty diff.
        const diffCalls = [
          getWorktreeNumstat(worktreePath, baseBranch),
          // Get name-status for file status (cross-platform)
          execFileAsync(getToolPath('git'), ['diff', '--name-status', baseBranch], {
            cwd: worktreePath,
            encoding: 'utf-8',
            maxBuffer: 10 * 1024 * 1024
          }).then(({ stdout }) => stdout.trim())
        ] as const;
        // zeenha fork: wait for both git calls, as in the status handler above, so a
        // failure does not return while the other git still runs in the worktree.
        await Promise.allSettled(diffCalls);
        const [numstat, nameStatus] = await Promise.all(diffCalls);

        // Parse name-status to get file statuses
        const statusMap: Record<string, 'added' | 'modified' | 'deleted' | 'renamed'> = {};
        nameStatus.split('\n').filter(Boolean).forEach((line: string) => {
          const [status, ...pathParts] = line.split('\t');
          const filePath = pathParts.join('\t'); // Handle files with tabs in name
          switch (status[0]) {
            case 'A': statusMap[filePath] = 'added'; break;
            case 'M': statusMap[filePath] = 'modified'; break;
            case 'D': statusMap[filePath] = 'deleted'; break;
            case 'R': statusMap[pathParts[1] || filePath] = 'renamed'; break;
            default: statusMap[filePath] = 'modified';
          }
        });

        // Parse numstat for additions/deletions
        for (const entry of parseNumstat(numstat)) {
          files.push({
            path: entry.path,
            status: statusMap[entry.path] || 'modified',
            additions: entry.additions,
            deletions: entry.deletions
          });
        }

        // Generate summary
        const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
        const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);
        const summary = `${files.length} files changed, ${totalAdditions} insertions(+), ${totalDeletions} deletions(-)`;

        return {
          success: true,
          data: { files, summary }
        };
      } catch (error) {
        console.error('Failed to get worktree diff:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to get worktree diff'
        };
      }
    }
  );

  /**
   * Merge the worktree changes into the main branch
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_MERGE,
    async (_, taskId: string, options?: { noCommit?: boolean }): Promise<IPCResult<WorktreeMergeResult>> =>
      handleWorktreeMerge(getMainWindow, taskId, options)
  );

  /**
   * Preview merge conflicts before actually merging
   * Uses the TypeScript MergeOrchestrator to analyze potential conflicts without applying changes
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_MERGE_PREVIEW,
    async (_, taskId: string): Promise<IPCResult<WorktreeMergeResult>> => {
      console.warn('[IPC] TASK_WORKTREE_MERGE_PREVIEW called with taskId:', taskId);
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          console.error('[IPC] Task not found:', taskId);
          return { success: false, error: 'Task not found' };
        }
        console.warn('[IPC] Found task:', task.specId, 'project:', project.name);

        // Check for uncommitted changes in the main project (only if not a bare repo)
        let hasUncommittedChanges = false;
        let uncommittedFiles: string[] = [];
        if (isGitWorkTree(project.path)) {
          try {
            refreshGitIndex(project.path);

            const gitStatus = execFileSync(getToolPath('git'), ['status', '--porcelain'], {
              cwd: project.path,
              encoding: 'utf-8'
            });

            if (gitStatus?.trim()) {
              // Parse the status output to get file names
              // Format: XY filename (where X and Y are status chars, then space, then filename)
              uncommittedFiles = gitStatus
                .split('\n')
                .filter(line => line.trim())
                .map(line => line.substring(3).trim()) // Skip 2 status chars + 1 space, trim any trailing whitespace
                .filter(file => file); // Remove empty strings from short/malformed status lines

              hasUncommittedChanges = uncommittedFiles.length > 0;
            }
          } catch (e) {
            console.error('[IPC] Failed to check git status:', e);
          }
        } else {
          console.warn('[IPC] Project is a bare repository - skipping uncommitted changes check');
        }

        const { branch: effectiveBaseBranch, source: baseBranchSource } = resolveTaskBaseBranchWithSource({
          project,
          specId: task.specId,
        });
        console.warn('[IPC] Using base branch for preview:', effectiveBaseBranch,
          `(source: ${baseBranchSource})`);

        // Run preview using the TypeScript MergeOrchestrator in dry-run mode
        // (no AI resolver needed for preview — only conflict detection and analysis)
        const storageDir = path.join(project.path, project.autoBuildPath || '.auto-claude');
        const orchestrator = new MergeOrchestrator({
          projectDir: project.path,
          storageDir,
          enableAi: false,
          dryRun: true,
        });

        // Refresh evolution data from git before previewing.
        // previewMerge() only reads from the in-memory evolutions map (loaded from file_evolution.json).
        // Without refreshFromGit(), the map is stale/empty for tasks whose evolution wasn't previously tracked.
        const worktreePath = findTaskWorktree(project.path, task.specId);
        if (worktreePath) {
          console.warn('[IPC] Refreshing evolution data from worktree:', worktreePath);
          await orchestrator.evolutionTracker.refreshFromGit(task.specId, worktreePath, effectiveBaseBranch);
        } else {
          console.warn('[IPC] No worktree found for preview — evolution data may be stale');
        }

        console.warn('[IPC] Running TypeScript merge preview for task:', task.specId);
        const previewResult = orchestrator.previewMerge([task.specId]);

        const summary = previewResult['summary'] as Record<string, number> | undefined;
        const rawConflicts = previewResult['conflicts'] as Array<Record<string, unknown>> | undefined;
        const filesToMerge = previewResult['files_to_merge'] as string[] | undefined;

        // Map orchestrator conflict format to frontend MergeConflict shape
        const mergeConflicts = (rawConflicts || []).map((c) => ({
          file: String(c['file'] ?? ''),
          location: String(c['location'] ?? ''),
          tasks: Array.isArray(c['tasks']) ? (c['tasks'] as string[]) : [],
          severity: (c['severity'] ?? 'low') as import('../../../shared/types/task').ConflictSeverity,
          canAutoMerge: Boolean(c['can_auto_merge']),
          strategy: c['strategy'] != null ? String(c['strategy']) : undefined,
          reason: String(c['reason'] ?? ''),
        }));

        // zeenha fork: tell the renderer how far the base has moved since the
        // worktree was created, so its existing "N new commits on base" notice
        // shows. Only the count is reported: no git conflicts were checked here,
        // so hasConflicts stays false.
        const commitsBehind = worktreePath
          ? await commitsBehindBase(worktreePath, getToolPath('git'), effectiveBaseBranch)
          : null;
        const gitConflicts = commitsBehind
          ? {
              hasConflicts: false,
              conflictingFiles: [],
              needsRebase: true,
              commitsBehind,
              baseBranch: effectiveBaseBranch.replace(/^origin\//, ''),
              specBranch: `auto-claude/${task.specId}`,
            }
          : undefined;

        return {
          success: true,
          data: {
            success: true,
            message: 'Preview completed',
            preview: {
              files: filesToMerge || [],
              conflicts: mergeConflicts,
              summary: {
                totalFiles: summary?.['total_files'] ?? 0,
                conflictFiles: summary?.['conflict_files'] ?? 0,
                totalConflicts: summary?.['total_conflicts'] ?? 0,
                autoMergeable: summary?.['auto_mergeable'] ?? 0,
                hasGitConflicts: false,
              },
              gitConflicts,
              // Include uncommitted changes info for the frontend
              uncommittedChanges: hasUncommittedChanges ? {
                hasChanges: true,
                files: uncommittedFiles,
                count: uncommittedFiles.length,
              } : null,
            },
          },
        };
      } catch (error) {
        console.error('[IPC] TASK_WORKTREE_MERGE_PREVIEW error:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to preview merge'
        };
      }
    }
  );

  /**
   * Discard the worktree changes
   * Per-spec architecture: Each spec has its own worktree at .auto-claude/worktrees/tasks/{spec-name}/
   *
   * Note: Uses the shared cleanupWorktree utility which handles Windows-specific issues
   * where `git worktree remove --force` fails when the directory contains untracked files.
   * See: https://github.com/AndyMik90/Auto-Claude/issues/1539
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_DISCARD,
    async (_, taskId: string, skipStatusChange?: boolean): Promise<IPCResult<WorktreeDiscardResult>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        // Find worktree at .auto-claude/worktrees/tasks/{spec-name}/
        const worktreePath = findTaskWorktree(project.path, task.specId);

        if (!worktreePath) {
          return {
            success: true,
            data: {
              success: true,
              message: 'No worktree to discard'
            }
          };
        }

        // Use the shared cleanup utility for robust, cross-platform worktree deletion
        const cleanupResult = await cleanupWorktree({
          worktreePath,
          projectPath: project.path,
          specId: task.specId,
          logPrefix: '[TASK_WORKTREE_DISCARD]',
          deleteBranch: true
        });

        if (!cleanupResult.success) {
          console.error('[TASK_WORKTREE_DISCARD] Cleanup failed:', cleanupResult.warnings);
          return {
            success: false,
            error: `Failed to discard worktree: ${cleanupResult.warnings.join('; ')}`
          };
        }

        // Log any non-fatal warnings
        if (cleanupResult.warnings.length > 0) {
          console.warn('[TASK_WORKTREE_DISCARD] Cleanup warnings:', cleanupResult.warnings);
        }

        pruneFinishedTask(
          project.path,
          path.join(project.path, project.autoBuildPath || '.auto-claude'),
          task.specId
        );

        // Only send status change to backlog if not skipped
        // (skip when caller will set a different status, e.g., 'done')
        if (!skipStatusChange) {
          clearCompletionRecord(task, project);
          // Route through TaskStateManager (XState) to avoid dual emission
          taskStateManager.handleManualStatusChange(taskId, 'backlog', task, project);
        }

        return {
          success: true,
          data: {
            success: true,
            message: 'Worktree discarded successfully'
          }
        };
      } catch (error) {
        console.error('Failed to discard worktree:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to discard worktree'
        };
      }
    }
  );

  // Promisified execFile for async git operations

  /**
   * Discard an orphaned worktree by spec name (no task association required)
   * Used when the worktree exists but the task is missing or git state is corrupted
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_DISCARD_ORPHAN,
    async (_, projectId: string, specName: string): Promise<IPCResult<WorktreeDiscardResult>> => {
      try {
        // Validate inputs
        if (!projectId || typeof projectId !== 'string') {
          console.error('discardOrphanedWorktree: Invalid projectId:', projectId);
          return { success: false, error: 'Invalid projectId' };
        }
        if (!specName || typeof specName !== 'string') {
          console.error('discardOrphanedWorktree: Invalid specName:', specName);
          return { success: false, error: 'Invalid specName' };
        }

        const project = projectStore.getProject(projectId);
        if (!project) {
          return { success: false, error: 'Project not found' };
        }

        // Validate project.path
        if (!project.path || typeof project.path !== 'string') {
          console.error('discardOrphanedWorktree: Project path is invalid:', project.path);
          return { success: false, error: 'Project path is invalid' };
        }

        // Find worktree at .auto-claude/worktrees/tasks/{spec-name}/
        const worktreePath = findTaskWorktree(project.path, specName);

        if (!worktreePath) {
          return {
            success: true,
            data: {
              success: true,
              message: 'No worktree to discard'
            }
          };
        }

        // Use cleanupWorktree for robust, cross-platform worktree deletion
        const cleanupResult = await cleanupWorktree({
          worktreePath,
          projectPath: project.path,
          specId: specName,
          logPrefix: '[ORPHAN_CLEANUP]',
          deleteBranch: true
        });

        if (!cleanupResult.success) {
          return {
            success: false,
            error: cleanupResult.warnings.join(', ') || 'Failed to cleanup orphaned worktree'
          };
        }

        pruneFinishedTask(
          project.path,
          path.join(project.path, project.autoBuildPath || '.auto-claude'),
          specName
        );

        return {
          success: true,
          data: {
            success: true,
            message: 'Orphaned worktree deleted successfully'
          }
        };
      } catch (error) {
        console.error('Failed to discard orphaned worktree:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to discard orphaned worktree'
        };
      }
    }
  );

  /**
   * List all spec worktrees for a project
   * Per-spec architecture: Each spec has its own worktree at .auto-claude/worktrees/tasks/{spec-name}/
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_LIST_WORKTREES,
    async (_, projectId: string, options?: { includeStats?: boolean }): Promise<IPCResult<WorktreeListResult>> => {
      try {
        // zeenha fork: the terminal worktree picker passes includeStats: false and
        // only needs identity (path, branch, base branch, orphan state), so skip the
        // per-worktree rev-list and diff calls. Anything else keeps full stats.
        const includeStats = options?.includeStats !== false;

        // Validate projectId
        if (!projectId || typeof projectId !== 'string') {
          console.error('listWorktrees: Invalid projectId:', projectId);
          return { success: false, error: 'Invalid projectId' };
        }

        const project = projectStore.getProject(projectId);
        if (!project) {
          return { success: false, error: 'Project not found' };
        }

// Validate project.path
        if (!project.path || typeof project.path !== 'string') {
          console.error('listWorktrees: Project path is invalid:', project.path);
          return { success: false, error: 'Project path is invalid' };
        }

        const worktreesDir = getTaskWorktreeDir(project.path);

        // Fetch tasks once before iterating (avoids repeated lookups per entry)
        // Used for orphan detection - worktrees without a matching task are orphaned
        const tasks = projectStore.getTasks(projectId);
        // Track if task lookup was successful (empty array with existing specs dir = lookup failed)
        const mainSpecsDir = path.join(project.path, '.auto-claude', 'specs');
        const taskLookupSuccessful = tasks.length > 0 || !existsSync(mainSpecsDir);

        // Helper to process a single worktree entry (async)
        const processWorktreeEntry = async (entry: string, entryPath: string): Promise<WorktreeListItem | null> => {
          try {
            // zeenha fork: a folder whose .git link is gone is not a worktree; git
            // inside it would report the PARENT repository (branch "main", its
            // stats). Send it down the broken-worktree path below instead.
            const topLevel = await execFileAsync(getToolPath('git'), ['rev-parse', '--show-toplevel'], {
              cwd: entryPath,
              encoding: 'utf-8'
            });
            if (realpathSync((topLevel.stdout as string).trim()) !== realpathSync(entryPath)) {
              throw new Error('not a git worktree (leftover folder)');
            }

            // Get branch info (async)
            const branchResult = await execFileAsync(getToolPath('git'), ['rev-parse', '--abbrev-ref', 'HEAD'], {
              cwd: entryPath,
              encoding: 'utf-8'
            });
            const branch = (branchResult.stdout as string).trim();

            // Get base branch using proper fallback chain:
            // 1. Task metadata baseBranch, 2. Project settings mainBranch, 3. main/master detection
            // Note: We do NOT use current HEAD as that may be a feature branch
            const baseBranch = resolveTaskBaseBranch({ project, specId: entry });

            // Check if there's a task associated with this worktree
            // A worktree without a task is considered orphaned (can happen if task was deleted)
            // Only mark as orphaned if task lookup was successful (avoid false positives)
            const hasTask = tasks.some(t => t.specId === entry);
            const isOrphaned = taskLookupSuccessful ? !hasTask : false;

            // zeenha fork: fast path leaves the stat fields undefined (not 0) so an
            // omitted count can never be read as a measured zero.
            if (!includeStats) {
              return { specName: entry, path: entryPath, branch, baseBranch, isOrphaned };
            }

            // Get commit count (async, cross-platform - no shell syntax)
            let commitCount = 0;
            try {
              const countResult = await execFileAsync(getToolPath('git'), ['rev-list', '--count', `${baseBranch}..HEAD`], {
                cwd: entryPath,
                encoding: 'utf-8'
              });
              commitCount = parseInt((countResult.stdout as string).trim(), 10) || 0;
            } catch {
              commitCount = 0;
            }

            // Get diff stats (async, cross-platform - no shell syntax)
            let filesChanged = 0;
            let additions = 0;
            let deletions = 0;

            try {
              const diffResult = await execFileAsync(getToolPath('git'), ['diff', '--shortstat', `${baseBranch}...HEAD`], {
                cwd: entryPath,
                encoding: 'utf-8'
              });
              const diffStat = (diffResult.stdout as string).trim();

              const filesMatch = diffStat.match(/(\d+) files? changed/);
              const addMatch = diffStat.match(/(\d+) insertions?/);
              const delMatch = diffStat.match(/(\d+) deletions?/);

              if (filesMatch) filesChanged = parseInt(filesMatch[1], 10) || 0;
              if (addMatch) additions = parseInt(addMatch[1], 10) || 0;
              if (delMatch) deletions = parseInt(delMatch[1], 10) || 0;
            } catch {
              // Ignore diff errors
            }

            return {
              specName: entry,
              path: entryPath,
              branch,
              baseBranch,
              commitCount,
              filesChanged,
              additions,
              deletions,
              isOrphaned
            };
          } catch (gitError) {
            // FIX: Don't skip worktree if git fails - it may be orphaned/corrupted
            // Include it so it can be managed (deleted if orphaned)
            const hasTask = tasks.some(t => t.specId === entry);
            console.warn(`[Worktree] Git commands failed for ${entry}, hasTask=${hasTask}:`, gitError);
            // Note: branch is empty - renderer should handle based on isOrphaned flag
            const isOrphaned = taskLookupSuccessful ? !hasTask : false;
            if (!includeStats) {
              return { specName: entry, path: entryPath, branch: '', baseBranch: '', isOrphaned };
            }
            return {
              specName: entry,
              path: entryPath,
              branch: '',
              baseBranch: '',
              commitCount: 0,
              filesChanged: 0,
              additions: 0,
              deletions: 0,
              isOrphaned
            };
          }
        };

        // Scan worktrees directory (async)
        if (!existsSync(worktreesDir)) {
          return { success: true, data: { worktrees: [] } };
        }

        const entries = await fsPromises.readdir(worktreesDir);

        // Process all worktrees in parallel for better performance
        const worktreePromises = entries.map(async (entry) => {
          const entryPath = path.join(worktreesDir, entry);
          try {
            const stat = await fsPromises.stat(entryPath);
            if (stat.isDirectory()) {
              return processWorktreeEntry(entry, entryPath);
            }
          } catch {
            // Skip entries that can't be stat'd
          }
          return null;
        });

        const results = await Promise.all(worktreePromises);
        const worktrees = results.filter((w): w is WorktreeListItem => w !== null);

        return { success: true, data: { worktrees } };
      } catch (error) {
        console.error('Failed to list worktrees:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to list worktrees'
        };
      }
    }
  );

  // Tool detection/launch handlers (detect tools, open in IDE/terminal) live in tool-handlers.ts

  /**
   * Clear the staged state for a task
   * This allows the user to re-stage changes if needed
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_CLEAR_STAGED_STATE,
    async (_, taskId: string): Promise<IPCResult<{ cleared: boolean }>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) {
          return { success: false, error: 'Task not found' };
        }

        const specsBaseDir = getSpecsDir(project.autoBuildPath);
        const specDir = path.join(project.path, specsBaseDir, task.specId);
        const planPath = path.join(specDir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN);

        // Use EAFP pattern (try/catch) instead of LBYL (existsSync check) to avoid TOCTOU race conditions
        const { promises: fsPromises } = require('fs');
        const isFileNotFound = (err: unknown): boolean =>
          !!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT');

        // Read, update, and write the plan file
        let planContent: string;
        try {
          planContent = await fsPromises.readFile(planPath, 'utf-8');
        } catch (readErr) {
          if (isFileNotFound(readErr)) {
            return { success: false, error: 'Implementation plan not found' };
          }
          throw readErr;
        }

        const plan = JSON.parse(planContent);

        // Clear the staged state flags
        delete plan.stagedInMainProject;
        delete plan.stagedAt;
        plan.updated_at = new Date().toISOString();

        await fsPromises.writeFile(planPath, JSON.stringify(plan, null, 2), 'utf-8');

        // Also update worktree plan if it exists
        const worktreePath = findTaskWorktree(project.path, task.specId);
        if (worktreePath) {
          const worktreePlanPath = path.join(worktreePath, specsBaseDir, task.specId, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN);
          try {
            const worktreePlanContent = await fsPromises.readFile(worktreePlanPath, 'utf-8');
            const worktreePlan = JSON.parse(worktreePlanContent);
            delete worktreePlan.stagedInMainProject;
            delete worktreePlan.stagedAt;
            worktreePlan.updated_at = new Date().toISOString();
            await fsPromises.writeFile(worktreePlanPath, JSON.stringify(worktreePlan, null, 2), 'utf-8');
          } catch (e) {
            // Non-fatal - worktree plan update is best-effort
            // ENOENT is expected when worktree has no plan file
            if (!isFileNotFound(e)) {
              console.warn('[CLEAR_STAGED_STATE] Failed to update worktree plan:', e);
            }
          }
        }

        // Invalidate tasks cache to force reload
        projectStore.invalidateTasksCache(project.id);

        return { success: true, data: { cleared: true } };
      } catch (error) {
        console.error('Failed to clear staged state:', error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to clear staged state'
        };
      }
    }
  );

  /**
   * zeenha fork: suggest a short Conventional Commits PR title for a task, from
   * its task title, commit log, diff summary and any work the coder left
   * uncommitted. Read-only: it never stages or commits (Create PR commits that
   * work only once the person confirms). Answers null (and the dialog keeps
   * the task title) when there is no worktree or the model's answer is not a
   * usable title.
   */
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_SUGGEST_PR_TITLE,
    async (_, taskId: string, targetBranch?: string): Promise<IPCResult<string | null>> => {
      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) return { success: false, error: 'Task not found' };
        if (targetBranch && !GIT_BRANCH_REGEX.test(targetBranch)) {
          return { success: false, error: 'Invalid target branch name' };
        }

        const worktreePath = findTaskWorktree(project.path, task.specId);
        if (!worktreePath) return { success: true, data: null };

        const baseBranch = resolveTaskBaseBranch({ project, specId: task.specId, override: targetBranch });

        const title = await suggestPRTitleForWorktree({
          worktreePath,
          gitPath: getToolPath('git'),
          baseBranch,
          taskTitle: task.title,
          specId: task.specId,
        });
        return { success: true, data: title };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Could not suggest a title' };
      }
    }
  );

  ipcMain.handle(IPC_CHANNELS.TASK_WORKTREE_CREATE_PR, (_, taskId: string, options?: WorktreeCreatePROptions) =>
    createTaskPullRequest(taskId, options)
  );

  // zeenha fork: regenerate verification evidence without publishing or changing QA/task status.
  ipcMain.handle(
    IPC_CHANNELS.TASK_WORKTREE_REFRESH_VERIFICATION,
    async (_, taskId: string, options?: WorktreeRefreshVerificationOptions): Promise<IPCResult<WorktreeRefreshVerificationResult>> => {
      const reply = (data: WorktreeRefreshVerificationResult): IPCResult<WorktreeRefreshVerificationResult> => ({ success: true, data });
      const fail = (description: string) => reply({ state: 'error', description });

      try {
        const { task, project } = findTaskAndProject(taskId);
        if (!task || !project) return fail('Task not found');

        const { specId, status } = task;
        const specPath = path.join(project.autoBuildPath || '.auto-claude', 'specs', specId);
        const specDir = path.join(project.path, specPath);
        if (!statSync(specDir, { throwIfNoEntry: false })?.isDirectory()) return fail('Spec directory not found');

        const worktreePath = findTaskWorktree(project.path, specId);
        if (!worktreePath) return fail('No worktree found for this task');
        if (options?.targetBranch && !GIT_BRANCH_REGEX.test(options.targetBranch)) return fail('Invalid target branch name');

        const commands = filterVerifyCommands(readProjectRepoConfig(project.path).verifyCommands);
        if (commands.length === 0) return reply({ state: 'not_configured' });
        if (status === 'queue' || status === 'in_progress' || status === 'ai_review' || refreshInFlight.has(taskId)) {
          return reply({ state: 'busy' });
        }

        refreshInFlight.add(taskId);
        try {
          const gitPath = getToolPath('git');
          const worktreeRoot = realpathSync(worktreePath);
          if (worktreeRoot === realpathSync(project.path)) return fail('No valid worktree found for this task');
          // A leftover worktree folder may resolve to the parent checkout. Don't commit there.
          const { stdout } = await execFileAsync(gitPath, ['rev-parse', '--show-toplevel'], {
            cwd: worktreePath, encoding: 'utf-8', env: getIsolatedGitEnv(), timeout: 10000,
          });
          if (realpathSync(stdout.trim()) !== worktreeRoot) return fail('No valid worktree found for this task');

          const configuredBranch = project.settings?.mainBranch;
          const baseBranch = resolveTaskBaseBranch({
            project: {
              ...project,
              settings: {
                // Keep project metadata precedence, but probe shared refs from the worktree
                // if neither the override, task metadata nor project settings supply a base.
                get mainBranch() {
                  return normalizeBranchName(configuredBranch) ? configuredBranch : detectTrunkBranch(worktreePath) ?? 'main';
                },
              },
            },
            specId,
            override: options?.targetBranch,
          });
          const commitError = await commitPendingWork(worktreePath, gitPath, capPRTitle(task.title) || `auto-claude: ${specId}`);
          if (commitError !== null) return fail('Could not commit pending work before refreshing verification');

          const worktreeSpecDir = path.join(worktreePath, specPath);
          const refreshStartedAt = new Date().toISOString();
          const result = await createEvidenceRecordingGate(
            (signal) => runVerifyGate({ worktreePath, projectPath: project.path, baseBranch, commands, signal }),
            {
              specDirs: [worktreeSpecDir, specDir],
              configFingerprint: computeVerificationConfigFingerprint({ commands, baseBranch }),
              commandCount: commands.length,
              readTaskHead: () => readTaskHead(worktreePath),
              log: (message) => appLogPort.warn(`[RefreshVerification] ${message}`),
            },
          )();

          const [worktreeRead, mainRead] = await Promise.all([
            readVerificationEvidence(worktreeSpecDir),
            readVerificationEvidence(specDir),
          ]);
          return reply(classifyRefreshVerification(result, selectEvidenceCopy(worktreeRead, mainRead), { notBefore: refreshStartedAt }));
        } finally {
          refreshInFlight.delete(taskId);
        }
      } catch {
        return fail('Failed to refresh verification');
      }
    },
  );
}

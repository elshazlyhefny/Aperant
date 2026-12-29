/**
 * zeenha fork: move a task to Done once its work is on the base branch.
 *
 * Nothing did this: after a merge someone marked each task Done by hand, and
 * until then every task depending on it stayed held in the queue. Runs on the
 * merged-cleanup timer, before the cleanup removes the branch.
 *
 * A task counts as landed when either holds:
 *   1. its recorded GitHub pull request is MERGED
 *   2. its branch was merged into the base branch as part of something else,
 *      such as one batch PR for many tasks. Only a real merge counts: a branch
 *      without commits of its own is also "contained" in the base branch, so a
 *      tip that lies on the base branch's own first-parent line proves nothing.
 */
import { execFile } from 'node:child_process';
import type { Project, Task } from '../shared/types';
import { isGitHubPullRequestUrl } from '../shared/utils/pull-request-status';
import { getToolPath } from './cli-tool-manager';
import { getIsolatedGitEnv } from './utils/git-isolation';

export interface MergedTaskSyncDeps {
  listProjects(): Project[];
  listTasks(projectId: string): Task[];
  isRunning(taskId: string): boolean;
  prState(prUrl: string, projectPath: string): Promise<{ state: string } | null>;
  findWorktree(projectPath: string, specId: string): string | null;
  hasUncommittedChanges(worktreePath: string): Promise<boolean>;
  baseBranch(project: Project, specId: string): Promise<string>;
  /** Update `origin/<branch>`; false when it could not be fetched. */
  fetchBase(projectPath: string, branch: string): Promise<boolean>;
  branchTip(projectPath: string, branch: string): Promise<string | null>;
  wasMergedInto(projectPath: string, commit: string, baseRef: string): Promise<boolean>;
  /** False when the task has gaps the user has not accepted (completion-gate.ts). */
  mayComplete(task: Task, project: Project): boolean;
  markDone(task: Task, project: Project): void;
}

const awaitsLanding = (task: Task): boolean =>
  !task.metadata?.archivedAt &&
  (task.status === 'pr_created' || (task.status === 'human_review' && task.reviewReason === 'completed'));

/** Returns the ids of the tasks moved to Done. Never throws: a task it cannot check stays where it is. */
export async function syncMergedTasks(deps: MergedTaskSyncDeps): Promise<string[]> {
  const done: string[] = [];
  for (const project of deps.listProjects()) {
    const fetched = new Map<string, Promise<boolean>>();
    for (const task of deps.listTasks(project.id).filter(awaitsLanding)) {
      try {
        if (deps.isRunning(task.id) || !(await hasLanded(deps, project, task, fetched))) continue;
        // Checked again: the user may have moved or started the task meanwhile.
        const current = deps.listTasks(project.id).find((t) => t.id === task.id);
        if (!current || !awaitsLanding(current) || deps.isRunning(task.id)) continue;
        if (!deps.mayComplete(current, project)) continue;
        deps.markDone(current, project);
        done.push(task.id);
      } catch {
        // Leave the task; the next run checks it again.
      }
    }
  }
  return done;
}

async function hasLanded(
  deps: MergedTaskSyncDeps,
  project: Project,
  task: Task,
  fetched: Map<string, Promise<boolean>>,
): Promise<boolean> {
  const prUrl = task.metadata?.prUrl;
  if (isGitHubPullRequestUrl(prUrl) && (await deps.prState(prUrl, project.path))?.state === 'MERGED') return true;

  const tip = await deps.branchTip(project.path, `auto-claude/${task.specId}`);
  if (!tip) return false;
  const base = await deps.baseBranch(project, task.specId);
  if (!fetched.has(base)) fetched.set(base, deps.fetchBase(project.path, base));
  if (!(await fetched.get(base))) return false;
  if (!(await deps.wasMergedInto(project.path, tip, `refs/remotes/origin/${base}`))) return false;
  const worktree = deps.findWorktree(project.path, task.specId);
  return !worktree || !(await deps.hasUncommittedChanges(worktree));
}

// =============================================================================
// Real git
// =============================================================================

function git(cwd: string, args: string[], timeout = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      getToolPath('git'),
      args,
      { cwd, env: { ...getIsolatedGitEnv(), GIT_TERMINAL_PROMPT: '0' }, timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf-8' },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout).trim())),
    );
  });
}

export async function fetchBaseBranch(projectPath: string, branch: string): Promise<boolean> {
  try {
    await git(projectPath, ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], 60_000);
    return true;
  } catch {
    return false;
  }
}

/** Is `commit` in `baseRef` through a merge, rather than on its first-parent line? */
export async function commitWasMergedInto(projectPath: string, commit: string, baseRef: string): Promise<boolean> {
  try {
    await git(projectPath, ['merge-base', '--is-ancestor', commit, baseRef]);
    const newer = (await git(projectPath, ['rev-list', '--first-parent', baseRef, `^${commit}`])).split('\n').filter(Boolean);
    const oldest = newer.at(-1);
    if (!oldest) return false; // the base branch still points at this commit
    return (await git(projectPath, ['rev-parse', `${oldest}^1`])) !== commit;
  } catch {
    return false;
  }
}

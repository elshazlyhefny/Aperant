/**
 * zeenha fork: open the pull request of a task that just finished, without a click.
 *
 * Off unless the project's `autoCreatePullRequests` is on. It uses the same path
 * as the Create PR button, so a missing or failed verification still stops it;
 * the task then stays in Human Review, as it does without this setting.
 */
import type { Project, Task } from '../../../shared/types';
import { createTaskPullRequest } from './worktree-handlers';

export function shouldOpenPullRequest(task: Task, project: Project): boolean {
  return (
    project.settings?.autoCreatePullRequests === true &&
    task.status === 'human_review' &&
    task.reviewReason === 'completed' &&
    !task.metadata?.prUrl &&
    !task.metadata?.archivedAt &&
    task.metadata?.useWorktree !== false
  );
}

/** The line for the task's log, or null when this task gets no automatic pull request. */
export async function openPullRequestWhenDone(task: Task, project: Project): Promise<string | null> {
  if (!shouldOpenPullRequest(task, project)) return null;
  const result = await createTaskPullRequest(task.id);
  return result.success && result.data?.prUrl
    ? `[Auto PR] Opened ${result.data.prUrl}`
    : `[Auto PR] Not opened, the task stays in Human Review: ${result.error ?? 'unknown error'}`;
}

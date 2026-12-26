import type { TaskStatus } from '../types/task';

const GITHUB_PR_URL = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+$/;

/** zeenha fork: a pull request whose merge Aperant can see (`gh pr view`). */
export function isGitHubPullRequestUrl(url: string | undefined): url is string {
  return url !== undefined && GITHUB_PR_URL.test(url);
}

/**
 * zeenha fork: the status of a task whose pull request was just opened.
 *
 * It used to be `done` at once, so tasks that depend on it left the queue
 * before its code was on the base branch. A GitHub PR now waits in `pr_created`
 * and main/merged-task-sync.ts moves it to `done` when it merges. Aperant does
 * not read merges on other forges, so those tasks still go straight to `done`.
 */
export function statusAfterPullRequest(prUrl: string): Extract<TaskStatus, 'pr_created' | 'done'> {
  return isGitHubPullRequestUrl(prUrl) ? 'pr_created' : 'done';
}

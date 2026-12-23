/**
 * zeenha fork: which half of the Human Review column a task belongs to.
 *
 * Human Review holds both finished work and tasks that stopped on a problem.
 * Four tasks that never started because the Claude login had expired sat there
 * looking like work to approve. The status stays 'human_review'; only the board
 * groups by the recorded reason.
 *
 * User-facing description: guides/human-review.md. Update it with this table.
 */
import type { ReviewReason, Task } from '../types';

export type ReviewGroup = 'stopped' | 'ready';

/** Display order of the groups: what needs fixing comes first. */
export const REVIEW_GROUPS: readonly ReviewGroup[] = ['stopped', 'ready'];

// A full Record, so a new ReviewReason does not compile until it has a group.
const GROUP_BY_REASON: Record<ReviewReason, ReviewGroup> = {
  errors: 'stopped',
  qa_rejected: 'stopped',
  stopped: 'stopped',
  token_budget: 'stopped',
  account_required: 'stopped',
  completed: 'ready',
  plan_review: 'ready',
};

/** A task with no recorded reason counts as ready, as it always has. */
export function getReviewGroup(task: Pick<Task, 'reviewReason'>): ReviewGroup {
  return (task.reviewReason && GROUP_BY_REASON[task.reviewReason]) || 'ready';
}

/** True for a Human Review task that stopped on a problem instead of finishing. */
export function isStoppedInReview(task: Pick<Task, 'status' | 'reviewReason'>): boolean {
  return task.status === 'human_review' && getReviewGroup(task) === 'stopped';
}

/** Stopped tasks first, keeping the given order inside each group. */
export function orderByReviewGroup<T extends Pick<Task, 'reviewReason'>>(tasks: readonly T[]): T[] {
  return REVIEW_GROUPS.flatMap((group) => tasks.filter((task) => getReviewGroup(task) === group));
}

/** zeenha fork: Human Review separates stopped tasks from finished ones. */
import { describe, expect, it } from 'vitest';
import type { ReviewReason } from '../../types';
import { getReviewGroup, isStoppedInReview, orderByReviewGroup } from '../review-group';

describe('review groups', () => {
  it.each(['errors', 'qa_rejected', 'stopped', 'token_budget', 'account_required'] as ReviewReason[])(
    '%s is a stop',
    (reviewReason) => expect(getReviewGroup({ reviewReason })).toBe('stopped')
  );

  it.each(['completed', 'plan_review', undefined] as (ReviewReason | undefined)[])(
    '%s is ready for review',
    (reviewReason) => expect(getReviewGroup({ reviewReason })).toBe('ready')
  );

  it('treats an unknown persisted reason as ready', () => {
    expect(getReviewGroup({ reviewReason: 'from_a_newer_version' as ReviewReason })).toBe('ready');
  });

  it('counts a task as stopped in review only in Human Review', () => {
    expect(isStoppedInReview({ status: 'human_review', reviewReason: 'errors' })).toBe(true);
    expect(isStoppedInReview({ status: 'in_progress', reviewReason: 'errors' })).toBe(false);
  });

  it('puts stopped tasks first and keeps the order inside each group', () => {
    const tasks = [
      { id: 'r1', reviewReason: 'completed' as const },
      { id: 's1', reviewReason: 'errors' as const },
      { id: 'r2' },
      { id: 's2', reviewReason: 'stopped' as const },
    ];
    expect(orderByReviewGroup(tasks).map((t) => t.id)).toEqual(['s1', 's2', 'r1', 'r2']);
  });
});

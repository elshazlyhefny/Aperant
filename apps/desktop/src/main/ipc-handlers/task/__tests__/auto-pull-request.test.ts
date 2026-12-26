import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, Task } from '../../../../shared/types';

const { createTaskPullRequest } = vi.hoisted(() => ({ createTaskPullRequest: vi.fn() }));
vi.mock('../worktree-handlers', () => ({ createTaskPullRequest }));

import { openPullRequestWhenDone } from '../auto-pull-request';

const project = { id: 'p', path: '/p', settings: { autoCreatePullRequests: true } } as unknown as Project;
const task = { id: 't', specId: 't', status: 'human_review', reviewReason: 'completed', metadata: {} } as unknown as Task;

describe('openPullRequestWhenDone', () => {
  beforeEach(() => createTaskPullRequest.mockReset());

  it('opens the pull request of a finished task', async () => {
    createTaskPullRequest.mockResolvedValue({ success: true, data: { success: true, prUrl: 'https://github.com/o/r/pull/1' } });
    expect(await openPullRequestWhenDone(task, project)).toContain('https://github.com/o/r/pull/1');
  });

  it('reports why it could not, instead of throwing', async () => {
    createTaskPullRequest.mockResolvedValue({ success: false, error: 'Checks failed' });
    expect(await openPullRequestWhenDone(task, project)).toContain('Checks failed');
  });

  it.each([
    ['the setting is off', task, { ...project, settings: {} }],
    ['QA rejected it', { ...task, reviewReason: 'qa_rejected' }, project],
    ['the plan waits for approval', { ...task, reviewReason: 'plan_review' }, project],
    ['it has a pull request', { ...task, metadata: { prUrl: 'https://github.com/o/r/pull/1' } }, project],
    ['it has no worktree', { ...task, metadata: { useWorktree: false } }, project],
  ])('does nothing when %s', async (_why, t, p) => {
    expect(await openPullRequestWhenDone(t as Task, p as Project)).toBeNull();
    expect(createTaskPullRequest).not.toHaveBeenCalled();
  });
});

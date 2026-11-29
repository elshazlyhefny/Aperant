/** @vitest-environment jsdom */

import { afterEach, describe, expect, it } from 'vitest';
import { PROJECT_DEFAULT_BRANCH } from '../../../shared/constants/task';
import type { TaskDraft } from '../../../shared/types';
import { isDraftEmpty, loadDraft, saveDraft } from '../task-store';

const base: TaskDraft = {
  projectId: 'p',
  title: '',
  description: '',
  category: '',
  priority: '',
  complexity: '',
  impact: '',
  model: '',
  thinkingLevel: '',
  images: [],
  referencedFiles: [],
  savedAt: new Date()
};

afterEach(() => {
  localStorage.clear();
});

describe('isDraftEmpty', () => {
  it('treats a missing draft as empty', () => {
    expect(isDraftEmpty(null)).toBe(true);
  });

  it('treats an untouched legacy draft as empty', () => {
    expect(isDraftEmpty(base)).toBe(true);
  });

  it('treats default execution options as empty', () => {
    const draft = {
      ...base,
      baseBranch: PROJECT_DEFAULT_BRANCH,
      useWorktree: true,
      taskDependencies: []
    };
    expect(isDraftEmpty(draft)).toBe(true);
  });

  it('retains a draft with only a non-default base branch', () => {
    expect(isDraftEmpty({ ...base, baseBranch: 'feature/x' })).toBe(false);
  });

  it('retains a draft with only a disabled worktree', () => {
    expect(isDraftEmpty({ ...base, useWorktree: false })).toBe(false);
  });

  it('retains a draft with only task dependencies', () => {
    expect(isDraftEmpty({ ...base, taskDependencies: ['001-a'] })).toBe(false);
  });
});

describe('task draft persistence', () => {
  it('round-trips non-default execution options', () => {
    const options = { baseBranch: 'feature/x', useWorktree: false, taskDependencies: ['001-a'] };
    saveDraft({ ...base, ...options });

    expect(loadDraft('p')).toMatchObject(options);
  });

  it('round-trips the inherited base branch sentinel unchanged', () => {
    saveDraft({ ...base, baseBranch: PROJECT_DEFAULT_BRANCH });

    expect(loadDraft('p')?.baseBranch).toBe(PROJECT_DEFAULT_BRANCH);
  });

  it('leaves execution options undefined in legacy drafts', () => {
    saveDraft(base);

    const loaded = loadDraft('p');
    expect(loaded).not.toBeNull();
    expect(loaded?.baseBranch).toBeUndefined();
    expect(loaded?.useWorktree).toBeUndefined();
    expect(loaded?.taskDependencies).toBeUndefined();
  });

  it('loads legacy JSON without requiring branch or prerequisite fields', () => {
    const legacyDraft = { ...base, title: 'Legacy draft' };
    localStorage.setItem('task-creation-draft-p', JSON.stringify(legacyDraft));

    const restoredDraft = loadDraft('p');

    expect(restoredDraft).toEqual(legacyDraft);
    expect(isDraftEmpty(restoredDraft)).toBe(false);
  });
});

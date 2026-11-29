/** @vitest-environment jsdom */

import { afterEach, describe, expect, it } from 'vitest';
import { PROJECT_DEFAULT_BRANCH } from '../../../shared/constants/task';
import type { TaskDraft } from '../../../shared/types';
import { isDraftEmpty, loadDraft, saveDraft } from '../task-store';

function makeDraft(overrides: Partial<TaskDraft> = {}): TaskDraft {
  return {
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
    savedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides
  };
}

describe('task creation drafts', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('treats a legacy draft with no content as empty', () => {
    expect(isDraftEmpty(makeDraft())).toBe(true);
  });

  it('keeps a draft with only prerequisites', () => {
    expect(isDraftEmpty(makeDraft({ taskDependencies: ['t1'] }))).toBe(false);
  });

  it('keeps a draft with only an explicit base branch', () => {
    expect(isDraftEmpty(makeDraft({ baseBranch: 'feature/x' }))).toBe(false);
  });

  it('treats an inherited branch and no prerequisites as empty', () => {
    expect(isDraftEmpty(makeDraft({ baseBranch: PROJECT_DEFAULT_BRANCH, taskDependencies: [] }))).toBe(true);
  });

  it('round-trips the base branch and prerequisite IDs', () => {
    saveDraft(makeDraft({ baseBranch: 'feature/x', taskDependencies: ['t1'] }));

    expect(loadDraft('p')).toMatchObject({
      baseBranch: 'feature/x',
      taskDependencies: ['t1']
    });
  });

  it('loads legacy JSON without requiring branch or prerequisite fields', () => {
    const legacyDraft = makeDraft({ title: 'Legacy draft' });
    localStorage.setItem('task-creation-draft-p', JSON.stringify(legacyDraft));

    const restoredDraft = loadDraft('p');

    expect(restoredDraft).toEqual(legacyDraft);
    expect(isDraftEmpty(restoredDraft)).toBe(false);
  });
});

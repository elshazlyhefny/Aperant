/**
 * @vitest-environment jsdom
 *
 * zeenha fork: a task that stopped in Human Review shows how far it really got,
 * not ticks on Plan, Code and QA.
 */
import '@testing-library/jest-dom/vitest';
import { render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ReviewReason, SubtaskStatus } from '../../../shared/types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { TaskCard } from '../TaskCard';

beforeAll(() => {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    disconnect() {}
  });
});

function steps(reviewReason: ReviewReason, subtaskStatuses: SubtaskStatus[]) {
  const task = {
    id: 't1', specId: '001-x', projectId: 'p1', title: 'Task', description: 'desc',
    status: 'human_review', reviewReason, logs: [], createdAt: new Date(), updatedAt: new Date(),
    // What the project store loads for every human_review task.
    executionProgress: { phase: 'complete', phaseProgress: 100, overallProgress: 100 },
    subtasks: subtaskStatuses.map((status, i) => ({ id: `s${i}`, title: '', description: '', status, files: [] })),
  } as never;
  render(<TaskCard task={task} onClick={() => {}} />);
  return ['plan', 'code', 'qa'].map((name) => {
    const step = screen.queryByText(`execution.shortPhases.${name}`);
    if (!step) return 'absent';
    if (step.querySelector('svg')) return 'done';
    return step.className.includes('text-warning') ? 'stopped' : 'pending';
  });
}

describe('phase steps on a stopped review card', () => {
  it('stops at Code when subtasks are unfinished', () => {
    expect(steps('account_required', ['pending'])).toEqual(['done', 'stopped', 'pending']);
  });

  it('stops at QA when every subtask is finished', () => {
    expect(steps('qa_rejected', ['completed', 'completed'])).toEqual(['done', 'done', 'stopped']);
  });

  it('never ticks a step for a task with no subtasks', () => {
    expect(steps('account_required', [])).not.toContain('done');
  });

  it('keeps every tick on finished work', () => {
    expect(steps('completed', ['completed'])).toEqual(['done', 'done', 'done']);
  });
});

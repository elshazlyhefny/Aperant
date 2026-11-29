/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { WorktreeDiff } from '../../../../../shared/types';
import { DiffViewDialog } from '../DiffViewDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key} ${JSON.stringify(opts)}` : key),
    i18n: { language: 'en' },
  }),
}));

const runnerPath = 'src/main/ai/session/runner.ts';
const runnerUtilsPath = 'src/main/ai/session/runner-utils.ts';
const appPath = 'src/renderer/App.tsx';
const readmePath = 'README.md';
const diff: WorktreeDiff = {
  summary: '4 files changed',
  files: [
    { path: runnerPath, status: 'modified', additions: 11, deletions: 1 },
    { path: runnerUtilsPath, status: 'added', additions: 22, deletions: 0 },
    { path: appPath, status: 'deleted', additions: 0, deletions: 33 },
    { path: readmePath, status: 'renamed', additions: 4, deletions: 4 },
  ],
};

const filterLabel = 'taskReview:diffView.filterLabel';
const clearFilterLabel = 'taskReview:diffView.clearFilter';
const matchCount = /taskReview:diffView\.matchCount/;
const noMatches = 'taskReview:diffView.noMatches';
const noChangedFiles = 'taskReview:diffView.noChangedFiles';

function renderDialog(worktreeDiff: WorktreeDiff | null = diff) {
  const props = { worktreeDiff, onOpenChange: vi.fn() };
  return { ...render(<DiffViewDialog open {...props} />), props };
}

function expectAllPaths() {
  for (const { path } of diff.files) {
    expect(screen.getByText(path)).toBeInTheDocument();
  }
}

function expectOnlyRunnerPaths() {
  expect(screen.getByText(runnerPath)).toBeInTheDocument();
  expect(screen.getByText(runnerUtilsPath)).toBeInTheDocument();
  expect(screen.queryByText(appPath)).not.toBeInTheDocument();
  expect(screen.queryByText(readmePath)).not.toBeInTheDocument();
}

function expectNoFilterControls() {
  expect(screen.queryByLabelText(filterLabel)).not.toBeInTheDocument();
  expect(screen.queryByText(matchCount)).not.toBeInTheDocument();
  expect(screen.queryByText(noMatches)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: clearFilterLabel })).not.toBeInTheDocument();
}

function changeFilter(value: string) {
  fireEvent.change(screen.getByLabelText(filterLabel), { target: { value } });
}

describe('DiffViewDialog', () => {
  it('shows a labeled search input and all paths without a match count initially', () => {
    renderDialog();

    const input = screen.getByLabelText(filterLabel);
    expect(input).toHaveAttribute('type', 'search');
    expect(input).toHaveAttribute('spellcheck', 'false');
    expect(input).toHaveAttribute('autocomplete', 'off');
    expectAllPaths();
    expect(screen.queryByText(matchCount)).not.toBeInTheDocument();
  });

  it('filters paths case-insensitively and announces the match count', () => {
    renderDialog();

    changeFilter('RUNNER');

    expectOnlyRunnerPaths();
    expect(screen.getByText('taskReview:diffView.matchCount {"count":2,"total":4}')).toHaveAttribute(
      'aria-live',
      'polite',
    );
  });

  it('ignores whitespace-only queries and trims search terms', () => {
    renderDialog();

    changeFilter('   ');
    expectAllPaths();
    expect(screen.queryByText(matchCount)).not.toBeInTheDocument();

    changeFilter('  runner  ');
    expectOnlyRunnerPaths();
  });

  it('preserves the unfiltered summary and the matching file details', () => {
    renderDialog();

    changeFilter('runner.ts');

    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription('4 files changed');
    expect(screen.getByText(runnerPath)).toBeInTheDocument();
    expect(screen.getByText('modified')).toBeInTheDocument();
    expect(screen.getByText('+11')).toBeInTheDocument();
    expect(screen.getByText('-1')).toBeInTheDocument();
  });

  it('shows the no-matches state and restores paths and input focus when cleared', () => {
    renderDialog();
    const input = screen.getByLabelText(filterLabel);

    changeFilter('zzz');

    expect(screen.getByRole('status')).toHaveTextContent(noMatches);
    expect(screen.queryByText(noChangedFiles)).not.toBeInTheDocument();
    expect(screen.getByText('taskReview:diffView.matchCount {"count":0,"total":4}')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: clearFilterLabel }));

    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expectAllPaths();
    expect(screen.queryByText(noMatches)).not.toBeInTheDocument();
    expect(screen.queryByText(matchCount)).not.toBeInTheDocument();
  });

  it('shows the empty-diff state without filter controls when there are no files', () => {
    renderDialog({ files: [], summary: '0 files changed' });

    expect(screen.getByText(noChangedFiles)).toBeInTheDocument();
    expectNoFilterControls();
  });

  it('shows the fallback description and empty-diff state for a null diff', () => {
    renderDialog(null);

    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription('taskReview:diffView.noChanges');
    expect(screen.getByText(noChangedFiles)).toBeInTheDocument();
    expectNoFilterControls();
  });

  it('resets the filter after the dialog closes and reopens', () => {
    const { rerender, props } = renderDialog();
    changeFilter('runner');
    expectOnlyRunnerPaths();

    rerender(<DiffViewDialog open={false} {...props} />);
    rerender(<DiffViewDialog open {...props} />);

    expect(screen.getByLabelText(filterLabel)).toHaveValue('');
    expectAllPaths();
  });

  it('allows file paths to wrap instead of truncating them', () => {
    renderDialog();

    const path = screen.getByText(runnerPath);
    expect(path).toHaveClass('break-all');
    expect(path).not.toHaveClass('truncate');
  });
});

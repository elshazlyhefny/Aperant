/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import type { IPCResult, JiraIssue, JiraIssuePage } from '../../../../shared/types';

// Stable references: the hook lists `t` in effect dependencies
const mockT = (key: string, opts?: { count?: number }) =>
  opts?.count !== undefined ? `${key}|${opts.count}` : key;
const mockI18n = { language: 'en' };
const mockTranslation = { t: mockT, i18n: mockI18n };

vi.mock('react-i18next', () => ({
  useTranslation: () => mockTranslation
}));

import { JiraTaskImportModal } from '../JiraTaskImportModal';

function makeIssue(key: string, alreadyImported = false): JiraIssue {
  return {
    id: key,
    key,
    summary: `Summary ${key}`,
    description: '',
    statusName: 'To Do',
    statusCategory: 'new',
    priorityName: 'High',
    issueType: 'Bug',
    labels: ['backend'],
    assigneeName: 'Alice',
    createdAt: '',
    updatedAt: '',
    url: '',
    alreadyImported
  };
}

function defer<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type IssuesResponse = IPCResult<JiraIssuePage>;
type DeferredIssues = ReturnType<typeof defer<IssuesResponse>>;

const api = {
  getJiraProjects: vi.fn(),
  getJiraIssues: vi.fn(),
  importJiraIssues: vi.fn()
};

function renderModal() {
  return render(
    <JiraTaskImportModal projectId="p1" open onOpenChange={vi.fn()} onImportComplete={vi.fn()} />
  );
}

function importButton() {
  return screen.getByRole<HTMLButtonElement>('button', { name: /import\.importButton/ });
}

describe('JiraTaskImportModal', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    (window as unknown as { electronAPI: unknown }).electronAPI = api;
    api.getJiraProjects.mockResolvedValue({ success: true, data: [] });
    api.getJiraIssues.mockResolvedValue({
      success: true,
      data: { issues: [makeIssue('PROJ-1'), makeIssue('PROJ-2', true)], isLast: true }
    });
    api.importJiraIssues.mockResolvedValue({
      success: true,
      data: { success: true, imported: 1, failed: 0, skipped: [] }
    });
  });

  it('renders issues and the already-imported badge', async () => {
    renderModal();
    expect(await screen.findByText('Summary PROJ-1')).toBeTruthy();
    expect(screen.getByText('Summary PROJ-2')).toBeTruthy();
    expect(screen.getAllByText('import.alreadyImported')).toHaveLength(1);
  });

  async function selectDuplicateAndImport() {
    await screen.findByText('Summary PROJ-2');
    fireEvent.click(screen.getByRole('checkbox', { name: 'PROJ-1' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'PROJ-2' }));
    fireEvent.click(screen.getByRole('button', { name: /import\.importButton/ }));
    await screen.findByText('import.duplicateWarning.title');
  }

  it('skips duplicates with allowDuplicates false', async () => {
    renderModal();
    await selectDuplicateAndImport();
    expect(api.importJiraIssues).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'import.skipReimport' }));
    await waitFor(() =>
      expect(api.importJiraIssues).toHaveBeenCalledWith('p1', ['PROJ-1'], false)
    );
  });

  it('imports duplicates with allowDuplicates true after confirmation', async () => {
    renderModal();
    await selectDuplicateAndImport();
    fireEvent.click(screen.getByRole('button', { name: 'import.confirmReimport' }));
    await waitFor(() =>
      expect(api.importJiraIssues).toHaveBeenCalledWith('p1', ['PROJ-1', 'PROJ-2'], true)
    );
    expect(await screen.findByText('import.successImported|1')).toBeTruthy();
  });

  it.each([
    {
      outcome: 'rejects',
      settle: (query: DeferredIssues) => query.reject(new Error('IPC failed')),
      error: 'import.errors.loadIssues'
    },
    {
      outcome: 'returns success:false',
      settle: (query: DeferredIssues) => query.resolve({ success: false, error: 'boom' }),
      error: 'boom'
    }
  ])('blocks importing while a replacement query is pending and after it $outcome', async ({
    settle,
    error
  }) => {
    renderModal();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'PROJ-1' }));
    expect(importButton().textContent).toContain('import.importButton|1');
    expect(importButton().disabled).toBe(false);

    const replacement = defer<IssuesResponse>();
    api.getJiraIssues.mockReturnValueOnce(replacement.promise);
    fireEvent.click(screen.getByRole('button', { name: 'import.refresh' }));

    expect(screen.getByText('import.loading')).toBeTruthy();
    expect(importButton().disabled).toBe(true);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'import.loadMore' })).toBeNull();

    await act(async () => {
      settle(replacement);
    });
    expect(screen.getByRole('alert').textContent).toContain(error);
    expect(screen.queryByText('import.loading')).toBeNull();
    expect(importButton().disabled).toBe(true);
    fireEvent.click(importButton());
    expect(api.importJiraIssues).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: 'rejection', settle: (page: DeferredIssues) => page.reject(new Error('IPC failed')) },
    {
      outcome: 'success',
      settle: (page: DeferredIssues) =>
        page.resolve({ success: true, data: { issues: [makeIssue('PROJ-5')], isLast: true } })
    }
  ])('ignores a stale Load more $outcome after Refresh', async ({ settle }) => {
    api.getJiraIssues.mockResolvedValueOnce({
      success: true,
      data: { issues: [makeIssue('PROJ-1')], isLast: false, nextPageToken: 'tok' }
    });
    renderModal();
    const loadMore = await screen.findByRole('button', { name: 'import.loadMore' });

    const stalePage = defer<IssuesResponse>();
    const replacement = defer<IssuesResponse>();
    api.getJiraIssues.mockReturnValueOnce(stalePage.promise).mockReturnValueOnce(replacement.promise);
    fireEvent.click(loadMore);
    fireEvent.click(screen.getByRole('button', { name: 'import.refresh' }));

    expect(api.getJiraIssues).toHaveBeenNthCalledWith(
      2,
      'p1',
      expect.objectContaining({ nextPageToken: 'tok' })
    );
    expect(api.getJiraIssues).toHaveBeenCalledTimes(3);
    expect(api.getJiraIssues.mock.calls[2][1]).not.toHaveProperty('nextPageToken');

    await act(async () => {
      settle(stalePage);
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('import.loading')).toBeTruthy();
    expect(screen.queryByText('Summary PROJ-5')).toBeNull();

    await act(async () => {
      replacement.resolve({ success: true, data: { issues: [makeIssue('PROJ-9')], isLast: true } });
    });
    expect(screen.getByText('Summary PROJ-9')).toBeTruthy();
    expect(screen.queryByText('Summary PROJ-1')).toBeNull();
    expect(screen.queryByText('Summary PROJ-5')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'import.loadMore' })).toBeNull();
  });

  it('clears the duplicate prompt and selection when a query replaces the same issues', async () => {
    renderModal();
    await selectDuplicateAndImport();
    expect(screen.getByRole('alertdialog')).toBeTruthy();

    const replacement = defer<IssuesResponse>();
    api.getJiraIssues.mockReturnValueOnce(replacement.promise);
    fireEvent.click(screen.getByRole('button', { name: 'import.refresh' }));

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'import.confirmReimport' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'import.skipReimport' })).toBeNull();

    await act(async () => {
      replacement.resolve({
        success: true,
        data: { issues: [makeIssue('PROJ-1'), makeIssue('PROJ-2', true)], isLast: true }
      });
    });
    for (const key of ['PROJ-1', 'PROJ-2']) {
      expect(screen.getByRole('checkbox', { name: key }).getAttribute('aria-checked')).toBe('false');
    }
    expect(importButton().textContent).toContain('import.importButton|0');
    expect(importButton().disabled).toBe(true);
    expect(api.importJiraIssues).not.toHaveBeenCalled();
  });
});

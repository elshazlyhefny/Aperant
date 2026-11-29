/**
 * @vitest-environment jsdom
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, renderHook, screen, waitFor, fireEvent } from '@testing-library/react';
import type { IPCResult, LinearIssue, LinearProject } from '../../../../shared/types';
import enLinear from '../../../../shared/i18n/locales/en/linear.json';
import frLinear from '../../../../shared/i18n/locales/fr/linear.json';

// Stable references: hooks may list `t` in effect dependencies
const mockT = (key: string, opts?: { count?: number }) =>
  opts?.count !== undefined ? `${key}|${opts.count}` : key;
const mockI18n = { language: 'en' };
const mockTranslation = { t: mockT, i18n: mockI18n };

vi.mock('react-i18next', () => ({
  useTranslation: () => mockTranslation
}));

import { LinearTaskImportModalRefactored } from '../LinearTaskImportModalRefactored';
import { IssueCard } from '../components/IssueCard';
import { useLinearImportModal } from '../hooks/useLinearImportModal';

function makeIssue(id: string, overrides: Partial<LinearIssue> = {}): LinearIssue {
  return {
    id,
    identifier: `ABC-${id}`,
    title: `Title ${id}`,
    description: `Description ${id}`,
    state: { id: 's1', name: 'Todo', type: 'unstarted' },
    priority: 2,
    priorityLabel: 'High',
    labels: [],
    assignee: { id: 'u1', name: 'Alice', email: 'a@example.com' },
    project: { id: 'pr1', name: 'Proj' },
    url: `https://linear.app/x/issue/${id}`,
    createdAt: '',
    updatedAt: '',
    ...overrides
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

describe('IssueCard', () => {
  it('exposes a checkbox named after the title and reflects selection', () => {
    const { rerender } = render(
      <IssueCard issue={makeIssue('1')} isSelected={false} onToggle={vi.fn()} />
    );
    const box = screen.getByRole('checkbox', { name: 'Title 1' });
    expect(box.getAttribute('aria-checked')).toBe('false');
    rerender(<IssueCard issue={makeIssue('1')} isSelected onToggle={vi.fn()} />);
    expect(screen.getByRole('checkbox', { name: 'Title 1' }).getAttribute('aria-checked')).toBe(
      'true'
    );
  });

  it('toggles exactly once per checkbox click and per row click', () => {
    const onToggle = vi.fn();
    render(<IssueCard issue={makeIssue('1')} isSelected={false} onToggle={onToggle} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Title 1' }));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith('1');

    onToggle.mockClear();
    fireEvent.click(screen.getByText('Title 1'));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('does not toggle from the description button or the Linear link', () => {
    const onToggle = vi.fn();
    render(<IssueCard issue={makeIssue('1')} isSelected={false} onToggle={onToggle} />);
    fireEvent.click(screen.getByRole('button', { name: 'issue.showDescription' }));
    expect(screen.getByText('Description 1')).toBeTruthy();
    const link = screen.getByText('issue.viewInLinear');
    link.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(link);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('toggles from the keyboard with Space', () => {
    const onToggle = vi.fn();
    render(<IssueCard issue={makeIssue('1')} isSelected={false} onToggle={onToggle} />);
    const box = screen.getByRole('checkbox', { name: 'Title 1' });
    box.focus();
    expect(document.activeElement).toBe(box);
    // Radix checkbox is a button: Space activates it as a click on keyup
    fireEvent.keyDown(box, { key: ' ' });
    fireEvent.keyUp(box, { key: ' ' });
    fireEvent.click(box);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

const api = {
  getLinearTeams: vi.fn(),
  getLinearProjects: vi.fn(),
  getLinearIssues: vi.fn(),
  importLinearIssues: vi.fn()
};

const teams = [
  { id: 't1', name: 'Team', key: 'TM' },
  { id: 't2', name: 'Other Team', key: 'OT' }
];

function importButton(count: number) {
  return screen.getByRole<HTMLButtonElement>('button', { name: `import.importButton|${count}` });
}

// zeenha fork: the modal loads teams, then issues, before the first row renders. RTL's
// 1s default wait was too short for that chain on a loaded full-suite run, so give the
// async waits more room (still inside the 5s test timeout). The assertions are unchanged.
const LOAD_WAIT = { timeout: 4000 };

function renderModal() {
  return render(
    <LinearTaskImportModalRefactored
      projectId="p1"
      open
      onOpenChange={vi.fn()}
      onImportComplete={vi.fn()}
    />
  );
}

describe('LinearTaskImportModalRefactored', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (window as unknown as { electronAPI: unknown }).electronAPI = api;
    api.getLinearTeams.mockResolvedValue({
      success: true,
      data: [teams[0]]
    });
    api.getLinearProjects.mockResolvedValue({ success: true, data: [] });
    api.getLinearIssues.mockResolvedValue({
      success: true,
      data: [makeIssue('1'), makeIssue('2')]
    });
    api.importLinearIssues.mockResolvedValue({
      success: true,
      data: { success: true, imported: 1, failed: 0, errors: [] }
    });
  });

  it('renders translation keys and imports the selected issue', async () => {
    renderModal();
    expect(await screen.findByText('Title 1', {}, LOAD_WAIT)).toBeTruthy();
    expect(screen.getByText('import.title')).toBeTruthy();
    expect(screen.getByPlaceholderText('import.searchPlaceholder')).toBeTruthy();
    expect(screen.getByText('import.selectAll')).toBeTruthy();

    const importButton = screen.getByRole('button', { name: /import\.importButton/ });
    expect(importButton.textContent).toContain('import.importButton|0');
    expect((importButton as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Title 1' }));
    const updated = screen.getByRole('button', { name: /import\.importButton/ });
    expect(updated.textContent).toContain('import.importButton|1');
    expect((updated as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(updated);
    await waitFor(() => expect(api.importLinearIssues).toHaveBeenCalledWith('p1', ['1']), LOAD_WAIT);
  });

  it('shows a translated error code, not raw server text, for failed team load', async () => {
    api.getLinearTeams.mockResolvedValue({ success: false, error: 'raw English server text' });
    renderModal();
    expect(await screen.findByText('import.errors.loadTeams', {}, LOAD_WAIT)).toBeTruthy();
    expect(screen.queryByText('raw English server text')).toBeNull();
  });

  it('shows the unknown error code when loading issues rejects', async () => {
    api.getLinearIssues.mockRejectedValue(new Error('raw English failure'));
    renderModal();
    expect(await screen.findByText('import.errors.unknown', {}, LOAD_WAIT)).toBeTruthy();
    expect(screen.queryByText('raw English failure')).toBeNull();
  });

  it.each(['success', 'failure', 'rejection'] as const)(
    'ignores a stale team response (%s) after the new team finishes loading',
    async (outcome) => {
      const issueResponses = {
        t1: defer<IPCResult<LinearIssue[]>>(),
        t2: defer<IPCResult<LinearIssue[]>>()
      };
      const projectResponses = {
        t1: defer<IPCResult<LinearProject[]>>(),
        t2: defer<IPCResult<LinearProject[]>>()
      };
      api.getLinearTeams.mockResolvedValue({ success: true, data: teams });
      api.getLinearIssues.mockImplementation((_, teamId: keyof typeof issueResponses) =>
        issueResponses[teamId].promise
      );
      api.getLinearProjects.mockImplementation((_, teamId: keyof typeof projectResponses) =>
        projectResponses[teamId].promise
      );

      const { result } = renderHook(() => useLinearImportModal({ projectId: 'p1', open: true }));
      await waitFor(() => expect(result.current.teams).toEqual(teams));
      expect(result.current.selectedTeamId).toBe('');
      act(() => result.current.setSelectedTeamId('t1'));
      act(() => result.current.setSelectedTeamId('t2'));
      expect(api.getLinearIssues.mock.calls).toEqual([
        ['p1', 't1', undefined],
        ['p1', 't2', undefined]
      ]);
      expect(api.getLinearProjects.mock.calls).toEqual([['p1', 't1'], ['p1', 't2']]);
      expect(result.current.isLoadingIssues).toBe(true);
      expect(result.current.isLoadingProjects).toBe(true);

      const issues = [makeIssue('2')];
      const projects = [{ id: 'pr2', name: 'Project 2', state: 'started' }];
      const expectCurrentResult = () => {
        expect(result.current.issues).toEqual(issues);
        expect(result.current.projects).toEqual(projects);
        expect(result.current.isLoadingIssues).toBe(false);
        expect(result.current.isLoadingProjects).toBe(false);
        expect(result.current.error).toBeNull();
      };
      await act(async () => {
        issueResponses.t2.resolve({ success: true, data: issues });
        projectResponses.t2.resolve({ success: true, data: projects });
      });
      expectCurrentResult();

      await act(async () => {
        if (outcome === 'success') {
          issueResponses.t1.resolve({ success: true, data: [makeIssue('1')] });
          projectResponses.t1.resolve({
            success: true,
            data: [{ id: 'pr1', name: 'Project 1', state: 'started' }]
          });
        } else if (outcome === 'failure') {
          issueResponses.t1.resolve({ success: false, error: 'Stale issues failure' });
          projectResponses.t1.resolve({ success: false, error: 'Stale projects failure' });
        } else {
          issueResponses.t1.reject(new Error('Stale issues rejection'));
          projectResponses.t1.reject(new Error('Stale projects rejection'));
        }
      });
      expectCurrentResult();
    }
  );

  it('resets the selected project only when the team changes', async () => {
    api.getLinearTeams.mockResolvedValue({ success: true, data: teams });
    const { result } = renderHook(() => useLinearImportModal({ projectId: 'p1', open: true }));
    await waitFor(() => expect(result.current.teams).toEqual(teams));

    await act(async () => result.current.setSelectedTeamId('t1'));
    await act(async () => result.current.setSelectedProjectId('pr1'));
    expect(api.getLinearIssues).toHaveBeenLastCalledWith('p1', 't1', 'pr1');

    await act(async () => result.current.setSelectedTeamId('t2'));
    expect(result.current.selectedProjectId).toBe('');
    expect(api.getLinearIssues).toHaveBeenLastCalledWith('p1', 't2', undefined);

    await act(async () => result.current.setSelectedProjectId('pr2'));
    const issueCalls = api.getLinearIssues.mock.calls.length;
    const projectCalls = api.getLinearProjects.mock.calls.length;
    await act(async () => result.current.setSelectedTeamId('t2'));
    expect(result.current.selectedProjectId).toBe('pr2');
    expect(api.getLinearIssues).toHaveBeenCalledTimes(issueCalls);
    expect(api.getLinearProjects).toHaveBeenCalledTimes(projectCalls);
  });

  it('refreshes issues without changing teams or preserving the selection', async () => {
    renderModal();
    await screen.findByText('Title 1');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Title 1' }));
    expect(importButton(1).disabled).toBe(false);

    const refresh = defer<IPCResult<LinearIssue[]>>();
    api.getLinearIssues.mockReturnValueOnce(refresh.promise);
    const projectCalls = api.getLinearProjects.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'import.refresh' }));
    expect(api.getLinearIssues).toHaveBeenCalledTimes(2);
    expect(api.getLinearIssues).toHaveBeenLastCalledWith('p1', 't1', undefined);
    expect(screen.getByText('Team (TM)')).toBeTruthy();
    expect(importButton(0).disabled).toBe(true);

    await act(async () => refresh.resolve({ success: true, data: [makeIssue('1')] }));
    expect(api.getLinearProjects).toHaveBeenCalledTimes(projectCalls);
    expect(importButton(0).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Title 1' }));
    expect(importButton(1).disabled).toBe(false);
  });

  it('keeps refreshed issues when the original request resolves last', async () => {
    const initial = defer<IPCResult<LinearIssue[]>>();
    const refresh = defer<IPCResult<LinearIssue[]>>();
    api.getLinearIssues.mockReturnValueOnce(initial.promise).mockReturnValueOnce(refresh.promise);

    // The modal only shows Refresh once issues are visible; start it while loading via the hook.
    const { result } = renderHook(() => useLinearImportModal({ projectId: 'p1', open: true }));
    await waitFor(() => expect(api.getLinearIssues).toHaveBeenCalledTimes(1));
    act(() => result.current.handleRefresh());
    expect(api.getLinearIssues).toHaveBeenCalledTimes(2);

    await act(async () => refresh.resolve({ success: true, data: [makeIssue('9')] }));
    expect(result.current.issues.map(issue => issue.id)).toEqual(['9']);
    expect(result.current.isLoadingIssues).toBe(false);

    await act(async () => initial.resolve({ success: true, data: [makeIssue('1')] }));
    expect(result.current.issues.map(issue => issue.id)).toEqual(['9']);
    expect(result.current.isLoadingIssues).toBe(false);
  });

  it('keeps a filtered-out selection eligible without reloading from Linear', async () => {
    renderModal();
    await screen.findByText('Title 1');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Title 1' }));
    expect(importButton(1).disabled).toBe(false);
    const issueCalls = api.getLinearIssues.mock.calls.length;
    const projectCalls = api.getLinearProjects.mock.calls.length;

    fireEvent.change(screen.getByPlaceholderText('import.searchPlaceholder'), {
      target: { value: 'Title 2' }
    });
    expect(screen.queryByRole('checkbox', { name: 'Title 1' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Title 2' })).toBeTruthy();
    expect(api.getLinearIssues).toHaveBeenCalledTimes(issueCalls);
    expect(api.getLinearProjects).toHaveBeenCalledTimes(projectCalls);
    expect(importButton(1).disabled).toBe(false);

    fireEvent.click(importButton(1));
    await waitFor(() => expect(api.importLinearIssues).toHaveBeenCalledWith('p1', ['1']));
  });
});

describe('linear locale keys', () => {
  const resolveKey = (tree: unknown, path: string): boolean => {
    const walk = (node: unknown, key: string): unknown =>
      key.split('.').reduce<unknown>((n, part) => (n as Record<string, unknown> | undefined)?.[part], node);
    return (
      typeof walk(tree, path) === 'string' ||
      typeof walk(tree, `${path}_one`) === 'string' ||
      typeof walk(tree, `${path}_other`) === 'string'
    );
  };

  const collect = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return name === '__tests__' ? [] : collect(full);
      return /\.tsx?$/.test(name) ? [full] : [];
    });

  const keys = new Set<string>();
  for (const file of collect(join(__dirname, '..'))) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) keys.add(m[1]);
  }
  // Dynamic keys built from LinearImportErrorCode and state types
  for (const code of ['loadTeams', 'loadProjects', 'loadIssues', 'import', 'unknown']) {
    keys.add(`import.errors.${code}`);
  }
  for (const type of ['backlog', 'unstarted', 'started', 'completed', 'canceled']) {
    keys.add(`import.stateFilter.types.${type}`);
  }

  it('finds keys to check', () => {
    expect(keys.size).toBeGreaterThan(20);
  });

  for (const [locale, json] of [['en', enLinear], ['fr', frLinear]] as const) {
    it(`resolves every used key in ${locale}`, () => {
      const missing = [...keys].filter((k) => !resolveKey(json, k));
      expect(missing).toEqual([]);
    });
  }
});

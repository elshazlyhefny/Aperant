/**
 * @vitest-environment jsdom
 */
/**
 * zeenha fork: the readiness panel fetches per project, ignores stale responses,
 * shows unverified apart from failed and only links into settings.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../../../shared/i18n';
import type { IPCResult, ReadinessCheck, ReadinessReport } from '../../../../shared/types';
import { ProjectReadinessPanel } from '../ProjectReadinessPanel';

function report(projectId: string, checks: ReadinessCheck[], ready?: boolean): ReadinessReport {
  return {
    version: 1,
    projectId,
    ready: ready ?? !checks.some((c) => c.status === 'unavailable' && c.blocking),
    checkedAt: 0,
    checks,
  };
}

const VALID_GIT: ReadinessCheck = { code: 'git.repository', status: 'valid', blocking: false, messageKey: 'gitRepository' };
const REMOTE: ReadinessCheck = { code: 'credentials.remote', status: 'unverified', blocking: false, messageKey: 'remoteNotVerified' };
const OAUTH: ReadinessCheck = {
  code: 'credentials.spec', status: 'unverified', blocking: false, messageKey: 'credentialsOauthUnverified',
  params: { phase: 'spec', provider: 'anthropic', account: 'Claude', source: 'legacy' },
};
const NO_COMMIT: ReadinessCheck = {
  code: 'git.commit', status: 'unavailable', blocking: true, messageKey: 'gitNoCommit', guidanceKey: 'gitInitialCommit',
};
const MISSING_ACCOUNT: ReadinessCheck = {
  code: 'credentials.coding', status: 'unavailable', blocking: true, messageKey: 'credentialsMissing',
  guidanceKey: 'credentialsMissing', params: { phase: 'coding', provider: 'openai' }, fixAction: { kind: 'app', section: 'accounts' },
};
const NO_PROVIDER: ReadinessCheck = {
  code: 'credentials.qa', status: 'unavailable', blocking: true, messageKey: 'credentialsNoProvider',
  guidanceKey: 'credentialsNoProvider', params: { phase: 'qa', source: 'defaultTaskAgent' }, fixAction: { kind: 'app', section: 'agent' },
};
const BASE_REF: ReadinessCheck = {
  code: 'git.base_ref', status: 'unavailable', blocking: true, messageKey: 'baseRefMissing', guidanceKey: 'baseRef',
  params: { base: 'develop', source: 'project' }, fixAction: { kind: 'project', section: 'general' },
};
const SANDBOX: ReadinessCheck = {
  code: 'sandbox.mode', status: 'unavailable', blocking: true, messageKey: 'sandboxUnavailable', guidanceKey: 'sandboxToolMissing',
  params: { mode: 'home-hidden', tool: 'sandbox-exec', installHint: null, reason: 'tool-missing' },
  fixAction: { kind: 'project', section: 'security' },
};

type Check = (projectId: string) => Promise<IPCResult<ReadinessReport>>;

function mockApi(check: Check) {
  const spies = {
    checkProjectReadiness: vi.fn(check),
    updateProjectSettings: vi.fn(),
    saveSettings: vi.fn(),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = spies;
  return spies;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

afterEach(async () => {
  await i18n.changeLanguage('en');
});

describe('ProjectReadinessPanel', () => {
  it('checks the given project on mount', async () => {
    const api = mockApi(async (id) => ({ success: true, data: report(id, [VALID_GIT]) }));
    render(<ProjectReadinessPanel projectId="p1" onOpenSettings={vi.fn()} />);
    expect(await screen.findByText('Ready')).toBeInTheDocument();
    expect(api.checkProjectReadiness).toHaveBeenCalledWith('p1');
    expect(screen.getByText('Git repository')).toBeInTheDocument();
    expect(screen.getByText('The project is a Git repository.')).toBeInTheDocument();
  });

  it('reruns the check and shows the new result', async () => {
    let call = 0;
    const api = mockApi(async (id) => {
      call += 1;
      return { success: true, data: report(id, call === 1 ? [VALID_GIT, NO_COMMIT] : [VALID_GIT]) };
    });
    render(<ProjectReadinessPanel projectId="p1" onOpenSettings={vi.fn()} />);
    expect(await screen.findByText('Not ready')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Rerun/ }));
    expect(await screen.findByText('Ready')).toBeInTheDocument();
    expect(api.checkProjectReadiness).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('readiness-check-git.commit')).not.toBeInTheDocument();
  });

  it('disables Rerun while a check is running', async () => {
    const pending = deferred<IPCResult<ReadinessReport>>();
    mockApi(() => pending.promise);
    render(<ProjectReadinessPanel projectId="p1" onOpenSettings={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Rerun/ })).toBeDisabled();
    await act(async () => pending.resolve({ success: true, data: report('p1', [VALID_GIT]) }));
    expect(screen.getByRole('button', { name: /Rerun/ })).toBeEnabled();
  });

  it('refetches for a new project and drops a late response for the old one', async () => {
    const first = deferred<IPCResult<ReadinessReport>>();
    const api = mockApi((id) => (id === 'old' ? first.promise : Promise.resolve({
      success: true, data: report('new', [VALID_GIT]),
    })));
    const { rerender } = render(<ProjectReadinessPanel projectId="old" onOpenSettings={vi.fn()} />);
    rerender(<ProjectReadinessPanel projectId="new" onOpenSettings={vi.fn()} />);
    expect(await screen.findByText('Ready')).toBeInTheDocument();
    await act(async () => first.resolve({ success: true, data: report('old', [VALID_GIT, NO_COMMIT]) }));
    expect(api.checkProjectReadiness).toHaveBeenNthCalledWith(1, 'old');
    expect(api.checkProjectReadiness).toHaveBeenNthCalledWith(2, 'new');
    expect(screen.getByText('Ready')).toBeInTheDocument();
    expect(screen.queryByTestId('readiness-check-git.commit')).not.toBeInTheDocument();
  });

  it('ignores a report that belongs to another project', async () => {
    mockApi(async () => ({ success: true, data: report('other', [VALID_GIT, NO_COMMIT]) }));
    render(<ProjectReadinessPanel projectId="p1" onOpenSettings={vi.fn()} />);
    await waitFor(() => expect(window.electronAPI.checkProjectReadiness).toHaveBeenCalled());
    await act(async () => {
      // Let the resolved response settle.
      await Promise.resolve();
    });
    expect(screen.queryByTestId('readiness-check-git.commit')).not.toBeInTheDocument();
    expect(screen.queryByText('Not ready')).not.toBeInTheDocument();
  });

  it('shows unverified apart from failed, and only failures make the project not ready', async () => {
    mockApi(async (id) => ({ success: true, data: report(id, [VALID_GIT, OAUTH, REMOTE]) }));
    const { unmount } = render(<ProjectReadinessPanel projectId="p1" onOpenSettings={vi.fn()} />);
    expect(await screen.findByText('Ready')).toBeInTheDocument();
    const unverified = screen.getByTestId('readiness-check-credentials.spec');
    expect(unverified).toHaveAttribute('data-status', 'unverified');
    expect(unverified).toHaveTextContent('Not verified with provider');
    expect(unverified.querySelector('[data-testid="readiness-status-unverified"]')).not.toBeNull();
    unmount();

    mockApi(async (id) => ({ success: true, data: report(id, [OAUTH, NO_COMMIT]) }));
    render(<ProjectReadinessPanel projectId="p1" onOpenSettings={vi.fn()} />);
    expect(await screen.findByText('Not ready')).toBeInTheDocument();
    const failed = screen.getByTestId('readiness-check-git.commit');
    expect(failed).toHaveTextContent('Failed');
    expect(failed).not.toHaveTextContent('Not verified with provider');
    expect(failed.querySelector('[data-testid="readiness-status-unavailable"]')).not.toBeNull();
    expect(failed.querySelector('[data-testid="readiness-status-unverified"]')).toBeNull();
  });

  it('opens the exact settings section for each fix action', async () => {
    mockApi(async (id) => ({ success: true, data: report(id, [MISSING_ACCOUNT, NO_PROVIDER, BASE_REF, SANDBOX]) }));
    const onOpenSettings = vi.fn();
    render(<ProjectReadinessPanel projectId="p1" onOpenSettings={onOpenSettings} />);
    await screen.findByText('Not ready');
    for (const [label, action] of [
      ['Fix in Accounts settings', { kind: 'app', section: 'accounts' }],
      ['Fix in Agent settings', { kind: 'app', section: 'agent' }],
      ['Fix in project settings', { kind: 'project', section: 'general' }],
      ['Fix in Security settings', { kind: 'project', section: 'security' }],
    ] as const) {
      fireEvent.click(screen.getByRole('button', { name: label }));
      expect(onOpenSettings).toHaveBeenLastCalledWith(action);
    }
    expect(onOpenSettings).toHaveBeenCalledTimes(4);
    // A missing install hint falls back to the tool name.
    expect(screen.getByText(/Install sandbox-exec so sandbox-exec can be found/)).toBeInTheDocument();
    expect(screen.getByText(/develop \(from project settings\)/)).toBeInTheDocument();
  });

  it('never writes settings and has no sandbox mode selector', async () => {
    const api = mockApi(async (id) => ({ success: true, data: report(id, [SANDBOX, MISSING_ACCOUNT]) }));
    render(<ProjectReadinessPanel projectId="p1" onOpenSettings={vi.fn()} />);
    await screen.findByText('Not ready');
    fireEvent.click(screen.getByRole('button', { name: /Rerun/ }));
    await screen.findByText('Not ready');
    expect(api.updateProjectSettings).not.toHaveBeenCalled();
    expect(api.saveSettings).not.toHaveBeenCalled();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(document.querySelector('select, input, textarea')).toBeNull();
  });

  it('shows the error state with a retry', async () => {
    let call = 0;
    const api = mockApi(async (id) => {
      call += 1;
      return call === 1 ? { success: false, error: 'Project not found' } : { success: true, data: report(id, [VALID_GIT]) };
    });
    render(<ProjectReadinessPanel projectId="p1" onOpenSettings={vi.fn()} />);
    expect(await screen.findByText('The readiness check failed: Project not found')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    expect(await screen.findByText('Ready')).toBeInTheDocument();
    expect(api.checkProjectReadiness).toHaveBeenCalledTimes(2);
  });

  it('maps a rejected request to the error state', async () => {
    mockApi(() => Promise.reject(new Error('ipc closed')));
    render(<ProjectReadinessPanel projectId="p1" onOpenSettings={vi.fn()} />);
    expect(await screen.findByText('The readiness check failed: ipc closed')).toBeInTheDocument();
  });

  it('renders in French', async () => {
    await i18n.changeLanguage('fr');
    mockApi(async (id) => ({ success: true, data: report(id, [OAUTH]) }));
    render(<ProjectReadinessPanel projectId="p1" onOpenSettings={vi.fn()} />);
    expect(await screen.findByText('Prêt')).toBeInTheDocument();
    expect(screen.getByText('Non vérifié auprès du fournisseur')).toBeInTheDocument();
  });
});

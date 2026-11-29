/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../../shared/i18n/locales/en/tasks.json';
import fr from '../../../../shared/i18n/locales/fr/tasks.json';
import type { IPCResult } from '../../../../shared/types/common';
import {
  VERIFICATION_BASE_MODES,
  VERIFICATION_DISPLAY_STATES,
  VERIFICATION_FAILURE_KINDS,
  VERIFICATION_FALLBACK_REASONS,
  VERIFICATION_UNAVAILABLE_REASONS,
  type TaskVerificationEvidenceView,
  type VerificationDisplayState,
} from '../../../../shared/types/verification-evidence';
import { TaskVerificationEvidence } from '../TaskVerificationEvidence';

type Read = IPCResult<TaskVerificationEvidenceView>;
const getTaskVerificationEvidence = vi.fn<(projectId: string, specId: string) => Promise<Read>>();
const task = { projectId: 'task-project', specId: '001-task' };
const HEAD = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const BASE = 'c'.repeat(40);

const fresh: TaskVerificationEvidenceView = {
  state: 'verified_fresh', reason: null, runState: 'passed', taskHead: HEAD, testedTree: TREE, baseCommit: BASE,
  baseRef: 'refs/remotes/origin/main', fetchSucceeded: true, baseMode: 'fresh_merged', fallbackReason: null,
  commandCount: 2, dirtyAtRun: false, snapshot: true, configFingerprint: 'd'.repeat(64),
  startedAt: '2026-11-27T12:00:00.000Z', finishedAt: '2026-11-27T12:05:00.000Z',
};

const examples: Record<VerificationDisplayState, TaskVerificationEvidenceView> = {
  verified_fresh: fresh,
  fallback: { ...fresh, state: 'fallback', reason: 'fetch_failed', fetchSucceeded: false, baseMode: 'local_merged', fallbackReason: 'fetch_failed' },
  failed: { ...fresh, state: 'failed', reason: 'command_failed', runState: 'failed', failureKind: 'command_failed', failedCommandIndex: 1 },
  skipped: { state: 'skipped', reason: null, runState: 'skipped', configFingerprint: 'd'.repeat(64), startedAt: fresh.startedAt },
  unavailable: { state: 'unavailable', reason: 'base_changed' },
};

beforeEach(() => {
  getTaskVerificationEvidence.mockReset();
  (window as unknown as { electronAPI: unknown }).electronAPI = { getTaskVerificationEvidence };
});

async function renderPanel({ open = true, lng = 'en' } = {}) {
  const i18n = createInstance();
  await i18n.init({ lng, resources: { en: { tasks: en }, fr: { tasks: fr } }, fallbackLng: false });
  const view = (isOpen: boolean, scope: typeof task) => (
    <I18nextProvider i18n={i18n}>
      <TaskVerificationEvidence task={scope} open={isOpen} />
    </I18nextProvider>
  );
  const { rerender, container } = render(view(open, task));
  return { container, show: (isOpen: boolean, scope = task) => rerender(view(isOpen, scope)) };
}

function pendingRead() {
  let resolve!: (result: Read) => void;
  getTaskVerificationEvidence.mockReturnValueOnce(new Promise((settle) => { resolve = settle; }));
  return resolve;
}

describe('TaskVerificationEvidence', () => {
  for (const lng of ['en', 'fr'] as const) {
    const locale = (lng === 'en' ? en : fr).verificationEvidence;
    for (const state of VERIFICATION_DISPLAY_STATES) {
      it(`renders the ${state} state in ${lng}`, async () => {
        const evidence = examples[state];
        getTaskVerificationEvidence.mockResolvedValue({ success: true, data: evidence });
        const { container } = await renderPanel({ lng });
        expect(screen.getByRole('region', { name: locale.title })).toBeInTheDocument();
        expect(await screen.findByText(locale.states[state])).toBeInTheDocument();
        if (evidence.reason) {
          expect(screen.getByText(locale.reasons[evidence.reason])).toBeInTheDocument();
        }
        expect(container.textContent).not.toContain('verificationEvidence.');
      });
    }
  }

  it('shows short SHAs, base details and the check time', async () => {
    getTaskVerificationEvidence.mockResolvedValue({ success: true, data: fresh });
    await renderPanel();
    expect(await screen.findByText('Verified against a fresh base')).toBeInTheDocument();
    expect(screen.getByTitle(HEAD)).toHaveTextContent(HEAD.slice(0, 12));
    expect(screen.getByTitle(TREE)).toHaveTextContent(TREE.slice(0, 12));
    expect(screen.getByTitle(BASE)).toHaveTextContent(BASE.slice(0, 12));
    expect(screen.getByText('origin/main')).toBeInTheDocument();
    expect(screen.getByText('Fetched')).toBeInTheDocument();
    expect(screen.getByText('Merged with the fetched base')).toBeInTheDocument();
    expect(screen.getByText('Checked at')).toBeInTheDocument();
    expect(document.querySelector('time')).toHaveAttribute('datetime', fresh.finishedAt);
    expect(screen.queryByText(en.verificationEvidence.dirtyAtRunNote)).not.toBeInTheDocument();
  });

  it('shows the failed command as a 1-based position', async () => {
    getTaskVerificationEvidence.mockResolvedValue({ success: true, data: examples.failed });
    await renderPanel();
    expect(await screen.findByText('Command 2 of 2')).toBeInTheDocument();
  });

  it('shows the failed command position in French', async () => {
    getTaskVerificationEvidence.mockResolvedValue({ success: true, data: examples.failed });
    await renderPanel({ lng: 'fr' });
    expect(await screen.findByText('Commande 2 sur 2')).toBeInTheDocument();
  });

  it('shows the dirty note when uncommitted edits existed at check time', async () => {
    getTaskVerificationEvidence.mockResolvedValue({
      success: true, data: { ...examples.fallback, state: 'unavailable', reason: 'task_changed', dirtyAtRun: true },
    });
    await renderPanel();
    expect(await screen.findByText(en.verificationEvidence.dirtyAtRunNote)).toBeInTheDocument();
    expect(screen.getByText('The task changed since this check.')).toBeInTheDocument();
  });

  it('renders nothing and does not read when closed', async () => {
    getTaskVerificationEvidence.mockResolvedValue({ success: true, data: fresh });
    const { container, show } = await renderPanel({ open: false });
    expect(container).toBeEmptyDOMElement();
    expect(getTaskVerificationEvidence).not.toHaveBeenCalled();
    show(true);
    expect(await screen.findByText('Verified against a fresh base')).toBeInTheDocument();
    show(false);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the loading state and refetches from the refresh button', async () => {
    const settle = pendingRead();
    getTaskVerificationEvidence.mockResolvedValueOnce({ success: true, data: fresh });
    await renderPanel();
    expect(screen.getByRole('status')).toHaveTextContent('Loading check evidence');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    await act(() => settle({ success: true, data: examples.unavailable }));
    expect(screen.getByText('No current evidence')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Verified against a fresh base')).toBeInTheDocument();
    expect(getTaskVerificationEvidence.mock.calls).toEqual([[task.projectId, task.specId], [task.projectId, task.specId]]);
  });

  it('resets and ignores stale reads when the project or spec changes', async () => {
    const settleOriginal = pendingRead();
    const settleOtherProject = pendingRead();
    const settleOtherSpec = pendingRead();
    const { show } = await renderPanel();
    const otherProject = { ...task, projectId: 'other-project' };
    show(true, otherProject);
    expect(getTaskVerificationEvidence).toHaveBeenLastCalledWith(otherProject.projectId, otherProject.specId);
    await act(() => settleOriginal({ success: true, data: fresh }));
    expect(screen.getByRole('status')).toHaveTextContent('Loading check evidence');
    expect(screen.queryByText('Verified against a fresh base')).not.toBeInTheDocument();
    await act(() => settleOtherProject({ success: true, data: examples.failed }));
    expect(screen.getByText('Checks failed')).toBeInTheDocument();
    const otherSpec = { ...otherProject, specId: '002-other' };
    show(true, otherSpec);
    expect(getTaskVerificationEvidence).toHaveBeenLastCalledWith(otherSpec.projectId, otherSpec.specId);
    expect(screen.getByRole('status')).toHaveTextContent('Loading check evidence');
    expect(screen.queryByText('Checks failed')).not.toBeInTheDocument();
    await act(() => settleOtherSpec({ success: true, data: examples.skipped }));
    expect(screen.getByText('Checks skipped')).toBeInTheDocument();
  });

  it('shows a fixed error for failed and rejected reads without leaking diagnostic text', async () => {
    const diagnostic = 'private bridge diagnostic /tmp/secret';
    getTaskVerificationEvidence.mockResolvedValueOnce({ success: false, error: diagnostic })
      .mockRejectedValueOnce(new Error(diagnostic));
    await renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the check evidence.');
    expect(screen.queryByText(diagnostic)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the check evidence.');
    expect(screen.queryByText(diagnostic)).not.toBeInTheDocument();
  });

  it('shows the fixed error in French', async () => {
    getTaskVerificationEvidence.mockResolvedValueOnce({ success: false, error: 'x' });
    await renderPanel({ lng: 'fr' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Impossible de lire les preuves de vérification.');
  });

  it('has a key for every state, reason and base mode in both locales', () => {
    const reasons = [...VERIFICATION_FALLBACK_REASONS, ...VERIFICATION_UNAVAILABLE_REASONS, ...VERIFICATION_FAILURE_KINDS];
    for (const { verificationEvidence } of [en, fr]) {
      const states: Record<string, string> = verificationEvidence.states;
      const reasonCopy: Record<string, string> = verificationEvidence.reasons;
      const baseModes: Record<string, string> = verificationEvidence.baseModes;
      for (const state of VERIFICATION_DISPLAY_STATES) expect(states[state]).toEqual(expect.any(String));
      for (const reason of reasons) expect(reasonCopy[reason]).toEqual(expect.any(String));
      for (const mode of VERIFICATION_BASE_MODES) expect(baseModes[mode]).toEqual(expect.any(String));
    }
    expect(en.verificationEvidence.fields.failedCommand).toBe('Command {{index}} of {{count}}');
    expect(fr.verificationEvidence.fields.failedCommand).toBe('Commande {{index}} sur {{count}}');
    expect(en.verificationEvidence.reasons.base_changed).toBe('The base moved since this check.');
  });
});

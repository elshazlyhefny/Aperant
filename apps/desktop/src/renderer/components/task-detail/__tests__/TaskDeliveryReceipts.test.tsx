/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../../shared/i18n/locales/en/tasks.json';
import fr from '../../../../shared/i18n/locales/fr/tasks.json';
import type { IPCResult } from '../../../../shared/types/common';
import {
  DELIVERY_EVENTS,
  DELIVERY_OPERATIONS,
  DELIVERY_PROVIDERS,
  DELIVERY_REASONS,
  type DeliveryReceipt,
} from '../../../../shared/types/delivery-receipt';
import { TaskDeliveryReceipts } from '../TaskDeliveryReceipts';

const getTaskDeliveryReceipts = vi.fn<(projectId: string, specId: string) => Promise<IPCResult<DeliveryReceipt[]>>>();
const task = { projectId: 'task-project', specId: '001-task' };
const comment: DeliveryReceipt = {
  id: 'comment', operation: 'issue_comment', provider: 'jira', event: 'review_ready',
  createdAt: '2026-11-27T12:00:00.000Z', status: 'delivered',
};
const transition: DeliveryReceipt = {
  ...comment, id: 'transition', operation: 'issue_transition', createdAt: '2026-11-27T12:02:00.000Z',
  status: 'unknown', reason: 'unconfirmed',
};
const webhook: DeliveryReceipt = {
  id: 'webhook', operation: 'webhook', provider: 'slack', event: 'pr_opened',
  createdAt: '2026-11-27T12:01:00.000Z', status: 'failed', reason: 'rate_limited',
};
const skipped: DeliveryReceipt = {
  id: 'skip', operation: 'issue_comment', event: 'blocked',
  createdAt: '2026-11-27T11:00:00.000Z', status: 'skipped', reason: 'not_linked',
};

beforeEach(() => {
  getTaskDeliveryReceipts.mockReset();
  (window as unknown as { electronAPI: unknown }).electronAPI = { getTaskDeliveryReceipts };
});

async function renderHistory({ open = true, lng = 'en' } = {}) {
  const i18n = createInstance();
  await i18n.init({ lng, resources: { en: { tasks: en }, fr: { tasks: fr } }, fallbackLng: false });
  const view = (isOpen: boolean, scope: typeof task) => (
    <I18nextProvider i18n={i18n}>
      <TaskDeliveryReceipts task={scope} open={isOpen} />
    </I18nextProvider>
  );
  const { rerender } = render(view(open, task));
  return (isOpen: boolean, scope = task) => rerender(view(isOpen, scope));
}

function pendingRead() {
  let resolve!: (result: IPCResult<DeliveryReceipt[]>) => void;
  getTaskDeliveryReceipts.mockReturnValueOnce(new Promise((settle) => { resolve = settle; }));
  return resolve;
}

// zeenha fork: the first test pays the cold render of the receipts tree in jsdom.
// Alone it is fast, but on a loaded full-suite run it went past the default 5s
// timeout. Same allowance as kanban-search.test.tsx.
describe('TaskDeliveryReceipts', { timeout: 20000 }, () => {
  it('shows distinct operations, outcomes and safe details in newest-first order', async () => {
    getTaskDeliveryReceipts.mockResolvedValue({ success: true, data: [skipped, comment, transition, webhook] });
    await renderHistory();
    expect(screen.getByRole('region', { name: 'Delivery history' })).toBeInTheDocument();
    const summary = await screen.findByRole('list', { name: 'Latest results' });
    const rows = within(summary).getAllByRole('listitem');
    expect(rows).toHaveLength(4);
    const [first, second, third, fourth] = rows;
    expect(first).toHaveTextContent('Issue state change');
    expect(first).toHaveTextContent('Jira');
    expect(first).toHaveTextContent('Ready for review');
    expect(first).toHaveTextContent('Not confirmed');
    expect(first).toHaveTextContent('No confirmation was recorded.');
    expect(first.querySelector('time')).toHaveAttribute('datetime', transition.createdAt);
    expect(second).toHaveTextContent('Webhook notification');
    expect(second).toHaveTextContent('Slack');
    expect(second).toHaveTextContent('Pull request opened');
    expect(second).toHaveTextContent('Failed');
    expect(third).toHaveTextContent('Issue comment');
    expect(third).toHaveTextContent('Delivered');
    expect(fourth).toHaveTextContent('Skipped');
    expect(fourth).toHaveTextContent('No linked issue was found.');
    expect(screen.getByText(/may still be underway or may have been interrupted/)).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toEqual([
      screen.getByRole('button', { name: 'Refresh' }),
      screen.getByRole('button', { name: 'View full history (4)' }),
    ]);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('summarizes an older failure followed by a success', async () => {
    const older: DeliveryReceipt = {
      id: 'old',
      operation: 'webhook',
      provider: 'slack',
      event: 'pr_opened',
      createdAt: '2026-11-27T10:00:00.000Z',
      status: 'failed',
      reason: 'rate_limited',
    };
    const newer: DeliveryReceipt = {
      id: 'new',
      operation: 'webhook',
      provider: 'slack',
      event: 'pr_opened',
      createdAt: '2026-11-27T12:00:00.000Z',
      status: 'delivered',
    };
    getTaskDeliveryReceipts.mockResolvedValue({ success: true, data: [older, newer] });
    await renderHistory();

    const summary = await screen.findByRole('list', { name: 'Latest results' });
    const latest = within(summary).getByRole('listitem');
    expect(latest).toHaveTextContent('Delivered');
    expect(latest).not.toHaveTextContent('Failed');

    fireEvent.click(screen.getByRole('button', { name: 'View full history (2)' }));
    const history = screen.getByRole('list', { name: 'Full delivery history' });
    const rows = within(history).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Delivered');
    expect(rows[1]).toHaveTextContent('Failed');
    expect(rows[1]).toHaveTextContent('The destination rate-limited the request.');
  });

  it('keeps a comment success separate from a state-change failure', async () => {
    const rejected: DeliveryReceipt = {
      ...transition,
      createdAt: '2026-11-27T12:00:00.500Z',
      status: 'failed',
      reason: 'rejected',
    };
    getTaskDeliveryReceipts.mockResolvedValue({ success: true, data: [comment, rejected] });
    await renderHistory();

    const summary = await screen.findByRole('list', { name: 'Latest results' });
    const rows = within(summary).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Issue state change');
    expect(rows[0]).toHaveTextContent('Failed');
    expect(rows[0]).toHaveTextContent('The destination rejected the request.');
    expect(rows[1]).toHaveTextContent('Issue comment');
    expect(rows[1]).toHaveTextContent('Delivered');
  });

  it('exposes an accessible, count-labelled disclosure', async () => {
    getTaskDeliveryReceipts.mockResolvedValue({ success: true, data: [skipped, comment, transition, webhook] });
    await renderHistory();

    const showHistory = await screen.findByRole('button', { name: 'View full history (4)' });
    expect(showHistory).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list', { name: 'Full delivery history' })).not.toBeInTheDocument();

    fireEvent.click(showHistory);
    const hideHistory = screen.getByRole('button', { name: 'Hide full history' });
    const history = screen.getByRole('list', { name: 'Full delivery history' });
    expect(hideHistory).toHaveAttribute('aria-expanded', 'true');
    expect(history.id).not.toBe('');
    expect(hideHistory).toHaveAttribute('aria-controls', history.id);
    const timestamps = within(history).getAllByRole('listitem').map((row) => row.querySelector('time')?.dateTime);
    expect(timestamps).toEqual([
      transition.createdAt,
      webhook.createdAt,
      comment.createdAt,
      skipped.createdAt,
    ]);

    fireEvent.click(hideHistory);
    expect(screen.getByRole('button', { name: 'View full history (4)' })).toHaveAttribute('aria-expanded', 'false');
    expect(history).not.toBeInTheDocument();
  });

  it('gives a receipt without a provider its own row and invents no destination', async () => {
    const linked: DeliveryReceipt = { ...comment, id: 'linked', event: 'blocked' };
    getTaskDeliveryReceipts.mockResolvedValue({ success: true, data: [skipped, linked] });
    await renderHistory();

    const summary = await screen.findByRole('list', { name: 'Latest results' });
    const rows = within(summary).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Jira');
    expect(rows[1]).toHaveTextContent('Skipped');
    for (const provider of Object.values(en.deliveryHistory.providers)) {
      expect(rows[1]).not.toHaveTextContent(provider);
    }
  });

  it('loads on opening and refreshes a late completion using the same task scope', async () => {
    const settle = pendingRead();
    getTaskDeliveryReceipts.mockResolvedValueOnce({ success: true, data: [comment] });
    const show = await renderHistory({ open: false });
    expect(getTaskDeliveryReceipts).not.toHaveBeenCalled();
    show(true);
    expect(screen.getByRole('status')).toHaveTextContent('Loading delivery history');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    await act(() => settle({ success: true, data: [] }));
    expect(screen.getByRole('status')).toHaveTextContent('No delivery history recorded for this task.');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Delivered')).toBeInTheDocument();
    expect(getTaskDeliveryReceipts.mock.calls).toEqual([[task.projectId, task.specId], [task.projectId, task.specId]]);
  });

  it('ignores stale reads after switching projects or closing and reopening', async () => {
    const settleOriginal = pendingRead();
    const settleOther = pendingRead();
    const settleReopened = pendingRead();
    const show = await renderHistory();
    const other = { ...task, projectId: 'other-project' };
    show(true, other);
    expect(getTaskDeliveryReceipts).toHaveBeenLastCalledWith(other.projectId, other.specId);
    await act(() => settleOriginal({ success: true, data: [comment] }));
    expect(screen.getByRole('status')).toHaveTextContent('Loading delivery history');
    expect(screen.queryByText('Delivered')).not.toBeInTheDocument();
    show(false, other);
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    show(true, other);
    await act(() => settleOther({ success: true, data: [transition] }));
    expect(screen.queryByText('Not confirmed')).not.toBeInTheDocument();
    await act(() => settleReopened({ success: true, data: [] }));
    expect(screen.getByRole('status')).toHaveTextContent('No delivery history recorded');
  });

  it('shows a fixed error for both failed and rejected reads without leaking diagnostic text', async () => {
    const diagnostic = 'private bridge diagnostic';
    getTaskDeliveryReceipts.mockResolvedValueOnce({ success: false, error: diagnostic })
      .mockRejectedValueOnce(new Error(diagnostic));
    await renderHistory();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read delivery history.');
    expect(screen.queryByText(diagnostic)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read delivery history.');
    expect(screen.queryByText(diagnostic)).not.toBeInTheDocument();
  });

  it('renders French labels and covers every receipt enum in both locales', async () => {
    getTaskDeliveryReceipts.mockResolvedValue({ success: true, data: [transition] });
    await renderHistory({ lng: 'fr' });
    expect(screen.getByRole('region', { name: 'Historique des envois' })).toBeInTheDocument();
    expect(await screen.findByText('Changement d’état du ticket')).toBeInTheDocument();
    expect(screen.getByText('Non confirmé')).toBeInTheDocument();
    for (const { deliveryHistory } of [en, fr]) {
      expect(Object.keys(deliveryHistory.operations)).toEqual(expect.arrayContaining([...DELIVERY_OPERATIONS]));
      expect(Object.keys(deliveryHistory.providers)).toEqual(expect.arrayContaining([...DELIVERY_PROVIDERS]));
      expect(Object.keys(deliveryHistory.events)).toEqual(expect.arrayContaining([...DELIVERY_EVENTS]));
      expect(Object.keys(deliveryHistory.statuses)).toEqual(expect.arrayContaining(['delivered', ...Object.keys(DELIVERY_REASONS)]));
      expect(Object.keys(deliveryHistory.reasons)).toEqual(expect.arrayContaining(Object.values(DELIVERY_REASONS).flat()));
    }
  });
});

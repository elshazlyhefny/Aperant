/**
 * @vitest-environment jsdom
 *
 * zeenha fork: the question shown when a task waits for the user's decision.
 */
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { option: string }) => (opts ? `${opts.option}*` : key),
    i18n: { language: 'en' },
  }),
}));
const store = vi.hoisted(() => ({ persistUpdateTask: vi.fn(), startTaskOrQueue: vi.fn(), replanFailedTask: vi.fn() }));
vi.mock('../../../stores/task-store', () => store);

import { OwnerDecisionPanel } from '../OwnerDecisionPanel';

const question = 'Refuse or keep?';
const earlier = { question: 'Before', answer: 'x' };
const task = (over = {}) => ({ id: 't1', status: 'error', metadata: { ownerDecisions: [earlier] }, ...over }) as never;
const getOpenDecision = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  store.persistUpdateTask.mockResolvedValue(true);
  store.startTaskOrQueue.mockResolvedValue({ action: 'started', success: true });
  store.replanFailedTask.mockResolvedValue({ action: 'started', success: true });
  getOpenDecision.mockResolvedValue({
    success: true,
    data: { question, options: [{ value: 'Refuse', effect: 'Connect again' }, { value: 'Keep' }], recommended: 'Refuse' },
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = { getOpenDecision };
});

describe('OwnerDecisionPanel', () => {
  it('shows nothing when the task has no open question', async () => {
    getOpenDecision.mockResolvedValue({ success: true, data: null });
    const { container } = render(<OwnerDecisionPanel task={task()} />);
    await waitFor(() => expect(getOpenDecision).toHaveBeenCalledWith('t1'));
    expect(container).toBeEmptyDOMElement();
  });

  it('saves the recommended answer next to earlier ones and starts the task', async () => {
    render(<OwnerDecisionPanel task={task()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Refuse*' }));
    await waitFor(() => expect(store.startTaskOrQueue).toHaveBeenCalledWith('t1'));
    expect(screen.getByText('Connect again')).toBeInTheDocument();
    expect(store.persistUpdateTask).toHaveBeenCalledWith('t1', {
      metadata: { ownerDecisions: [earlier, { question, answer: 'Refuse' }] },
    });
    expect(store.replanFailedTask).not.toHaveBeenCalled();
  });

  it('plans again for another answer, but not when the task already has code changes', async () => {
    const view = render(<OwnerDecisionPanel task={task()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Keep' }));
    await waitFor(() => expect(store.replanFailedTask).toHaveBeenCalledWith('t1'));
    expect(store.startTaskOrQueue).not.toHaveBeenCalled();
    view.unmount();

    render(<OwnerDecisionPanel task={task({ status: 'human_review' })} />);
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: ' Something else ' } });
    fireEvent.click(screen.getByRole('button', { name: 'tasks:ownerDecision.send' }));
    await waitFor(() => expect(store.startTaskOrQueue).toHaveBeenCalledWith('t1'));
    expect(store.persistUpdateTask).toHaveBeenLastCalledWith('t1', {
      metadata: { ownerDecisions: [earlier, { question, answer: 'Something else' }] },
    });
  });

  it('does not start when the answer could not be saved', async () => {
    store.persistUpdateTask.mockResolvedValue(false);
    render(<OwnerDecisionPanel task={task()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Refuse*' }));
    await screen.findByText('tasks:ownerDecision.saveFailed');
    expect(store.startTaskOrQueue).not.toHaveBeenCalled();
  });
});

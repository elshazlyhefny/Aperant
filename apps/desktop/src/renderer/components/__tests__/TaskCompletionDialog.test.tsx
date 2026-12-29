/**
 * @vitest-environment jsdom
 */
import '../../../shared/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { persistTaskStatus } from '../../stores/task-store';
import { TaskCompletionDialog } from '../TaskCompletionDialog';

const gaps = { key: 'k', unfinishedSubtasks: [{ id: 's1', title: 'Wire the hooks' }], totalSubtasks: 5, qa: 'missing' as const };
const api = {
  checkTaskCompletion: vi.fn(),
  acceptIncompleteTask: vi.fn(async () => ({ success: true })),
  updateTaskStatus: vi.fn(async () => ({ success: true })),
};

describe('approval before Done', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(window, { electronAPI: api });
    render(<TaskCompletionDialog />);
  });

  it('asks nothing for a complete task', async () => {
    api.checkTaskCompletion.mockResolvedValue({ success: true, data: null });
    expect(await persistTaskStatus('t', 'done')).toEqual({ success: true });
    expect(api.acceptIncompleteTask).not.toHaveBeenCalled();
  });

  it('shows the gaps and changes nothing when the user cancels', async () => {
    api.checkTaskCompletion.mockResolvedValue({ success: true, data: gaps });
    const result = persistTaskStatus('t', 'done');
    expect(await screen.findByText('Wire the hooks')).toBeTruthy();
    act(() => { fireEvent.click(screen.getByRole('button', { name: /cancel/i })); });
    expect(await result).toEqual({ success: false, cancelled: true });
    expect(api.acceptIncompleteTask).not.toHaveBeenCalled();
    expect(api.updateTaskStatus).not.toHaveBeenCalled();
  });

  it('records the approval, then completes the task', async () => {
    api.checkTaskCompletion.mockResolvedValue({ success: true, data: gaps });
    const result = persistTaskStatus('t', 'done');
    const accept = await screen.findByRole('button', { name: /approve as it is/i });
    act(() => { fireEvent.click(accept); });
    expect(await result).toEqual({ success: true });
    expect(api.acceptIncompleteTask).toHaveBeenCalledWith('t', 'k');
    expect(api.updateTaskStatus).toHaveBeenCalledOnce();
  });

  it('does not ask for other statuses', async () => {
    await persistTaskStatus('t', 'queue');
    expect(api.checkTaskCompletion).not.toHaveBeenCalled();
  });
});

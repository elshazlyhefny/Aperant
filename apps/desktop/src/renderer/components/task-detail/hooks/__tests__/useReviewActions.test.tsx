/**
 * @vitest-environment jsdom
 */
// zeenha fork: cover review mutation outcomes and isolate late results to their original task.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImageAttachment, IPCResult, Task, WorktreeMergeResult } from '../../../../../shared/types';
import { submitReview } from '../../../../stores/task-store';
import { useReviewActions } from '../useReviewActions';

const updateTask = vi.hoisted(() => vi.fn());
vi.mock('../../../../stores/task-store', () => ({
  submitReview: vi.fn(),
  useTaskStore: { getState: () => ({ updateTask }) },
}));

const submitReviewMock = vi.mocked(submitReview);
const task: Task = {
  id: 'task-a',
  specId: 'a',
  projectId: 'project',
  title: 'Task A',
  description: '',
  status: 'human_review',
  reviewReason: 'completed',
  subtasks: [],
  logs: [],
  metadata: { sourceType: 'manual' },
  createdAt: new Date(),
  updatedAt: new Date(),
};
const nextTask: Task = { ...task, id: 'task-b', specId: 'b', title: 'Task B' };
const img: ImageAttachment = { id: 'img', filename: 'feedback.png', mimeType: 'image/png', size: 4, data: 'AAAAAA==' };
const stagedResult: IPCResult<WorktreeMergeResult> = {
  success: true,
  data: { success: true, staged: true, message: 'm', projectPath: '/p', suggestedCommitMessage: 'c' },
};

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function mockElectronAPI() {
  return {
    mergeWorktree: vi.fn<typeof window.electronAPI.mergeWorktree>(),
    discardWorktree: vi.fn<typeof window.electronAPI.discardWorktree>(),
    createWorktreePR: vi.fn<typeof window.electronAPI.createWorktreePR>(),
  };
}

function renderActions() {
  const onClose = vi.fn();
  const onDiscarded = vi.fn();
  return {
    ...renderHook(useReviewActions, { initialProps: { task, onClose, onDiscarded } }),
    onClose,
    onDiscarded,
  };
}

function fillDraft(feedback: ReturnType<typeof useReviewActions>['feedback']) {
  act(() => {
    feedback.setText('fix it');
    feedback.setImages([img]);
  });
}

describe('useReviewActions', () => {
  let api: ReturnType<typeof mockElectronAPI>;

  beforeEach(() => {
    api = mockElectronAPI();
    vi.stubGlobal('electronAPI', api);
    submitReviewMock.mockReset();
    updateTask.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not call any mutation on mount', () => {
    renderActions();
    expect(submitReviewMock).not.toHaveBeenCalled();
    expect(api.mergeWorktree).not.toHaveBeenCalled();
    expect(api.discardWorktree).not.toHaveBeenCalled();
    expect(api.createWorktreePR).not.toHaveBeenCalled();
  });

  it.each(['resolves false', 'rejects'])('keeps the draft when submit %s', async (outcome) => {
    if (outcome === 'rejects') submitReviewMock.mockRejectedValueOnce(new Error('ipc down'));
    else submitReviewMock.mockResolvedValueOnce(false);
    const { result } = renderActions();
    fillDraft(result.current.feedback);

    await act(() => result.current.feedback.submit());

    expect(result.current.feedback).toMatchObject({
      text: 'fix it', images: [img], isSubmitting: false, error: 'submitFailed',
    });
  });

  it('clears the draft and error on a successful retry', async () => {
    submitReviewMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { result } = renderActions();
    fillDraft(result.current.feedback);
    await act(() => result.current.feedback.submit());
    expect(result.current.feedback.error).toBe('submitFailed');

    await act(() => result.current.feedback.submit());

    expect(submitReviewMock).toHaveBeenCalledTimes(2);
    expect(submitReviewMock).toHaveBeenLastCalledWith(task.id, false, 'fix it', [img]);
    expect(result.current.feedback).toMatchObject({ text: '', images: [], isSubmitting: false, error: null });
  });

  it('does not submit whitespace without images', async () => {
    const { result } = renderActions();
    act(() => result.current.feedback.setText('  '));
    await act(() => result.current.feedback.submit());

    expect(submitReviewMock).not.toHaveBeenCalled();
    expect(result.current.feedback).toMatchObject({ text: '  ', isSubmitting: false, error: null });
  });

  it('submits an image-only draft and keeps the attachment on failure', async () => {
    submitReviewMock.mockResolvedValueOnce(false);
    const { result } = renderActions();
    act(() => result.current.feedback.setImages([img]));
    await act(() => result.current.feedback.submit());

    expect(submitReviewMock).toHaveBeenCalledWith(task.id, false, '', [img]);
    expect(result.current.feedback).toMatchObject({ text: '', images: [img], error: 'submitFailed' });
  });

  it.each([
    { reason: new Error('ipc down'), message: 'ipc down' },
    { reason: new Error(''), message: 'Failed to discard changes' },
    { reason: 'ipc down', message: 'Failed to discard changes' },
  ])('ends pending and leaves the dialog open when discard rejects with $reason', async ({ reason, message }) => {
    api.discardWorktree.mockRejectedValueOnce(reason);
    const { result, onClose, onDiscarded } = renderActions();

    await act(() => result.current.discard());

    expect(result.current).toMatchObject({ isDiscarding: false, error: message, discardError: message });
    expect(onClose).not.toHaveBeenCalled();
    expect(onDiscarded).not.toHaveBeenCalled();
  });

  it.each([
    { response: { success: true, data: { success: false, message: 'locked' }, error: 'boom' }, message: 'locked' },
    { response: { success: false, error: 'boom' }, message: 'boom' },
    { response: { success: false }, message: 'Failed to discard changes' },
  ])('ends pending and reports "$message" for an unsuccessful discard', async ({ response, message }) => {
    api.discardWorktree.mockResolvedValueOnce(response);
    const { result, onClose, onDiscarded } = renderActions();

    await act(() => result.current.discard());

    expect(result.current).toMatchObject({ isDiscarding: false, error: message, discardError: message });
    expect(onClose).not.toHaveBeenCalled();
    expect(onDiscarded).not.toHaveBeenCalled();
  });

  it('closes the discard dialog before closing the modal on success', async () => {
    api.discardWorktree.mockResolvedValueOnce({ success: true, data: { success: true, message: '' } });
    const { result, onClose, onDiscarded } = renderActions();

    await act(() => result.current.discard());

    expect(api.discardWorktree).toHaveBeenCalledWith(task.id);
    expect(onDiscarded).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDiscarded).toHaveBeenCalledBefore(onClose);
    expect(result.current).toMatchObject({ isDiscarding: false, error: null, discardError: null });
  });

  it('publishes staged results without closing for a stage-only merge', async () => {
    api.mergeWorktree.mockResolvedValueOnce(stagedResult);
    const { result, onClose } = renderActions();
    act(() => result.current.setStageOnly(true));

    await act(() => result.current.merge());

    expect(api.mergeWorktree).toHaveBeenCalledWith(task.id, { noCommit: true });
    expect(result.current).toMatchObject({
      stagedSuccess: 'm', stagedProjectPath: '/p', suggestedCommitMessage: 'c', isMerging: false,
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on a successful full merge by default', async () => {
    api.mergeWorktree.mockResolvedValueOnce({ success: true, data: { success: true, message: '' } });
    const { result, onClose } = renderActions();

    await act(() => result.current.merge());

    expect(api.mergeWorktree).toHaveBeenCalledWith(task.id, { noCommit: false });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(result.current.isMerging).toBe(false);
  });

  it('reports a merge rejection without setting a discard error', async () => {
    api.mergeWorktree.mockRejectedValueOnce(new Error('merge failed'));
    const { result, onClose } = renderActions();

    await act(() => result.current.merge());

    expect(result.current).toMatchObject({ isMerging: false, error: 'merge failed', discardError: null });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('preserves conflict fields when create PR fails', async () => {
    api.createWorktreePR.mockResolvedValueOnce({
      success: false,
      error: 'e',
      data: { success: false, errorCode: 'BASE_CONFLICT', conflictFiles: ['a'] },
    });
    const { result } = renderActions();

    await act(async () => {
      expect(await result.current.createPR({})).toStrictEqual({
        success: false, error: 'e', errorCode: 'BASE_CONFLICT', conflictFiles: ['a'],
        prUrl: undefined, alreadyExists: false,
      });
    });

    expect(result.current.isCreatingPR).toBe(false);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('returns the created PR and updates the task and its metadata', async () => {
    const data = { success: true, prUrl: 'https://example.com/pr/1' };
    const options = { draft: true };
    api.createWorktreePR.mockResolvedValueOnce({ success: true, data });
    const { result } = renderActions();

    await act(async () => {
      expect(await result.current.createPR(options)).toEqual(data);
    });

    expect(api.createWorktreePR).toHaveBeenCalledWith(task.id, options);
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(task.id, {
      status: 'done', metadata: { ...task.metadata, prUrl: data.prUrl },
    });
    expect(result.current.isCreatingPR).toBe(false);
  });

  it('resets the draft and ignores a failed submit after switching tasks', async () => {
    const pending = deferred<boolean>();
    submitReviewMock.mockReturnValueOnce(pending.promise);
    const { result, rerender, onClose, onDiscarded } = renderActions();
    fillDraft(result.current.feedback);

    act(() => { void result.current.feedback.submit(); });
    expect(result.current.feedback.isSubmitting).toBe(true);
    rerender({ task: nextTask, onClose, onDiscarded });
    expect(result.current.feedback).toMatchObject({ text: '', images: [], error: null, isSubmitting: false });

    await act(async () => pending.resolve(false));

    expect(result.current.feedback).toMatchObject({ text: '', images: [], error: null, isSubmitting: false });
  });

  it.each([
    { selection: 'another task', finalTask: nextTask },
    { selection: 'the original task again', finalTask: task },
  ])('ignores a successful merge after switching to $selection', async ({ finalTask }) => {
    const pending = deferred<IPCResult<WorktreeMergeResult>>();
    api.mergeWorktree.mockReturnValueOnce(pending.promise);
    const { result, rerender, onClose, onDiscarded } = renderActions();

    act(() => { void result.current.merge(); });
    expect(result.current.isMerging).toBe(true);
    rerender({ task: nextTask, onClose, onDiscarded });
    expect(result.current.isMerging).toBe(false);
    rerender({ task: finalTask, onClose, onDiscarded });

    await act(async () => pending.resolve({ success: true, data: { success: true, message: '' } }));

    expect(result.current).toMatchObject({ isMerging: false, error: null, stagedSuccess: null });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('clears the staged outcome and action error without resetting the merge preference', async () => {
    api.mergeWorktree.mockResolvedValueOnce(stagedResult);
    api.discardWorktree.mockResolvedValueOnce({ success: false, error: 'locked' });
    const { result } = renderActions();
    act(() => result.current.setStageOnly(true));
    await act(() => result.current.merge());
    await act(() => result.current.discard());
    expect(result.current).toMatchObject({ stagedSuccess: 'm', error: 'locked', discardError: 'locked' });

    act(() => result.current.clearOutcome());

    expect(result.current).toMatchObject({
      stagedSuccess: null, stagedProjectPath: undefined, suggestedCommitMessage: undefined,
      error: null, discardError: null, stageOnly: true,
    });
  });
});

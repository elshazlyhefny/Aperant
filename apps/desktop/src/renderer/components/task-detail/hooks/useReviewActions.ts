// zeenha fork: gives the Human Review mutations (feedback, merge, discard, create PR) one owner so each operation's pending/error/success transitions live together.
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ImageAttachment, Task, WorktreeCreatePROptions, WorktreeCreatePRResult } from '../../../../shared/types';
import { confirmTaskCompletion } from '../../../stores/completion-gate-store';
import { submitReview, useTaskStore } from '../../../stores/task-store';
import { statusAfterPullRequest } from '../../../../shared/utils/pull-request-status';

export type FeedbackSubmitError = 'submitFailed';

export interface ReviewFeedbackDraft {
  text: string;
  images: ImageAttachment[];
  isSubmitting: boolean;
  error: FeedbackSubmitError | null;
  setText: (value: string) => void;
  setImages: (images: ImageAttachment[]) => void;
  submit: () => Promise<void>;
}

export interface ReviewActions {
  feedback: ReviewFeedbackDraft;
  isMerging: boolean;
  isDiscarding: boolean;
  isCreatingPR: boolean;
  error: string | null;
  discardError: string | null;
  stageOnly: boolean;
  setStageOnly: (value: boolean) => void;
  stagedSuccess: string | null;
  stagedProjectPath: string | undefined;
  suggestedCommitMessage: string | undefined;
  merge: () => Promise<void>;
  discard: () => Promise<void>;
  createPR: (options: WorktreeCreatePROptions) => Promise<WorktreeCreatePRResult>;
  clearOutcome: () => void;
  clearError: () => void;
}

export function useReviewActions({ task, onClose, onDiscarded }: {
  task: Task;
  onClose: () => void;
  onDiscarded: () => void;
}): ReviewActions {
  const [text, setText] = useState('');
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [feedbackError, setFeedbackError] = useState<FeedbackSubmitError | null>(null);
  const [isMerging, setIsMerging] = useState(false);
  const [isDiscarding, setIsDiscarding] = useState(false);
  const [isCreatingPR, setIsCreatingPR] = useState(false);
  const [actionError, setActionError] = useState<{ action: 'merge' | 'discard'; message: string } | null>(null);
  const [stageOnly, setStageOnly] = useState(false); // Default to full merge for proper cleanup (fixes #243)
  const [stagedSuccess, setStagedSuccess] = useState<string | null>(null);
  const [stagedProjectPath, setStagedProjectPath] = useState<string | undefined>(undefined);
  const [suggestedCommitMessage, setSuggestedCommitMessage] = useState<string | undefined>(undefined);
  const activeTaskRef = useRef<{ taskId: string } | null>(null);

  const clearError = useCallback(() => setActionError(null), []);
  const clearOutcome = useCallback(() => {
    setStagedSuccess(null);
    setStagedProjectPath(undefined);
    setSuggestedCommitMessage(undefined);
    clearError();
  }, [clearError]);

  useLayoutEffect(() => {
    // Use a fresh scope so results stay stale even if the user returns to the same task.
    activeTaskRef.current = { taskId: task.id };
    setText('');
    setImages([]);
    setFeedbackError(null);
    setIsSubmitting(false);
    setIsMerging(false);
    setIsDiscarding(false);
    setIsCreatingPR(false);
    clearOutcome();

    return () => {
      activeTaskRef.current = null;
    };
  }, [task.id, clearOutcome]);

  const submit = useCallback(async () => {
    if (!text.trim() && images.length === 0) return;
    const taskId = task.id;
    const scope = activeTaskRef.current;
    if (scope?.taskId !== taskId) return;
    setIsSubmitting(true);
    setFeedbackError(null);
    try {
      const ok = await submitReview(taskId, false, text, images);
      if (activeTaskRef.current !== scope) return;
      if (ok) {
        setText('');
        setImages([]);
      } else {
        setFeedbackError('submitFailed');
      }
    } catch {
      if (activeTaskRef.current === scope) setFeedbackError('submitFailed');
    } finally {
      if (activeTaskRef.current === scope) setIsSubmitting(false);
    }
  }, [task.id, text, images]);

  const merge = useCallback(async () => {
    const taskId = task.id;
    const scope = activeTaskRef.current;
    if (scope?.taskId !== taskId) return;
    setIsMerging(true);
    setActionError(null);
    try {
      if (!stageOnly && !(await confirmTaskCompletion(taskId))) return;
      if (activeTaskRef.current !== scope) return;
      const result = await window.electronAPI.mergeWorktree(taskId, { noCommit: stageOnly });
      if (activeTaskRef.current !== scope) return;
      if (result.success && result.data?.success) {
        if (stageOnly && result.data.staged) {
          setActionError(null);
          setStagedSuccess(result.data.message || 'Changes staged in main project');
          setStagedProjectPath(result.data.projectPath);
          setSuggestedCommitMessage(result.data.suggestedCommitMessage);
        } else {
          onClose();
        }
      } else {
        setActionError({ action: 'merge', message: result.data?.message || result.error || 'Failed to merge changes' });
      }
    } catch (error) {
      if (activeTaskRef.current === scope) {
        setActionError({ action: 'merge', message: error instanceof Error ? error.message : 'Unknown error during merge' });
      }
    } finally {
      if (activeTaskRef.current === scope) setIsMerging(false);
    }
  }, [task.id, stageOnly, onClose]);

  const discard = useCallback(async () => {
    const taskId = task.id;
    const scope = activeTaskRef.current;
    if (scope?.taskId !== taskId) return;
    setIsDiscarding(true);
    setActionError(null);
    try {
      const result = await window.electronAPI.discardWorktree(taskId);
      if (activeTaskRef.current !== scope) return;
      if (result.success && result.data?.success) {
        onDiscarded();
        if (activeTaskRef.current === scope) onClose();
      } else {
        setActionError({ action: 'discard', message: result.data?.message || result.error || 'Failed to discard changes' });
      }
    } catch (err) {
      if (activeTaskRef.current === scope) {
        setActionError({ action: 'discard', message: (err instanceof Error && err.message) || 'Failed to discard changes' });
      }
    } finally {
      if (activeTaskRef.current === scope) setIsDiscarding(false);
    }
  }, [task.id, onClose, onDiscarded]);

  const createPR = useCallback(async (options: WorktreeCreatePROptions) => {
    const taskId = task.id;
    const taskMetadata = task.metadata;
    const scope = activeTaskRef.current;
    const isCurrentTask = scope?.taskId === taskId;
    if (isCurrentTask) setIsCreatingPR(true);
    try {
      if (!(await confirmTaskCompletion(taskId))) return { success: false, errorCode: 'TASK_INCOMPLETE' as const };
      const result = await window.electronAPI.createWorktreePR(taskId, options);
      if (result.success && result.data) {
        // Update single task in store with new status and prUrl (more efficient than reloading all tasks)
        if (result.data.success && result.data.prUrl) {
          useTaskStore.getState().updateTask(taskId, {
            status: statusAfterPullRequest(result.data.prUrl),
            metadata: { ...taskMetadata, prUrl: result.data.prUrl }
          });
        }
        return result.data;
      }
      // Propagate IPC error; let CreatePRDialog use its i18n fallback.
      // zeenha fork: keep the failure's errorCode and conflictFiles when present.
      return { prUrl: undefined, alreadyExists: false, ...result.data, success: false, error: result.error ?? result.data?.error };
    } catch (error) {
      // Propagate actual error message; let CreatePRDialog handle i18n fallback for undefined
      return { success: false, error: error instanceof Error ? error.message : undefined, prUrl: undefined, alreadyExists: false };
    } finally {
      if (isCurrentTask && activeTaskRef.current === scope) setIsCreatingPR(false);
    }
  }, [task.id, task.metadata]);

  return {
    feedback: { text, images, isSubmitting, error: feedbackError, setText, setImages, submit },
    isMerging,
    isDiscarding,
    isCreatingPR,
    error: actionError?.message ?? null,
    discardError: actionError?.action === 'discard' ? actionError.message : null,
    stageOnly,
    setStageOnly,
    stagedSuccess,
    stagedProjectPath,
    suggestedCommitMessage,
    merge,
    discard,
    createPR,
    clearOutcome,
    clearError,
  };
}

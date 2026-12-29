/**
 * zeenha fork: asks the user before an unfinished or unreviewed task becomes Done
 * or gets a pull request. The main process enforces the rule (completion-gate.ts);
 * this only collects the approval, through one dialog mounted in App.
 */
import { create } from 'zustand';
import type { TaskCompletionGaps } from '../../shared/types';

interface PendingApproval {
  taskId: string;
  gaps: TaskCompletionGaps;
  answer: (accepted: boolean) => void;
}

interface CompletionGateState {
  pending: PendingApproval | null;
  ask: (taskId: string, gaps: TaskCompletionGaps) => Promise<boolean>;
}

export const useCompletionGateStore = create<CompletionGateState>((set, get) => ({
  pending: null,
  ask: (taskId, gaps) =>
    new Promise((resolve) => {
      get().pending?.answer(false);
      set({
        pending: {
          taskId,
          gaps,
          answer: (accepted) => {
            set({ pending: null });
            resolve(accepted);
          },
        },
      });
    }),
}));

/** False only when the user was asked and declined. */
export async function confirmTaskCompletion(taskId: string): Promise<boolean> {
  try {
    const check = await window.electronAPI.checkTaskCompletion(taskId);
    if (!check.success || !check.data) return true;
    if (!(await useCompletionGateStore.getState().ask(taskId, check.data))) return false;
    await window.electronAPI.acceptIncompleteTask(taskId, check.data.key);
  } catch (error) {
    console.error('[completion-gate] Check failed:', error);
  }
  return true; // the main process still refuses a task that has gaps nobody accepted
}

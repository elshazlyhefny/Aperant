/** zeenha fork: render and dispatch share one execution decision so stale local state never overrides current daemon ownership. */
import type { ReviewReason, TaskStatus } from '../../../shared/types';

export type ExecutionAction =
  | { kind: 'daemon_stop' }
  | { kind: 'recover' }
  | { kind: 'resume' }
  | { kind: 'local_stop' }
  | { kind: 'local_start' }
  | { kind: 'none' };

export type ExecutionActionKind = ExecutionAction['kind'];

export interface ExecutionActionInput {
  status: TaskStatus;
  reviewReason?: ReviewReason;
  isDaemonRun: boolean;
  isRunning: boolean;
  isStuck: boolean;
  isIncomplete: boolean;
}

export function selectExecutionAction(input: ExecutionActionInput): ExecutionAction {
  if (input.isDaemonRun) return { kind: 'daemon_stop' };
  if (input.isStuck) return { kind: 'recover' };
  if (input.isIncomplete || input.reviewReason === 'account_required') return { kind: 'resume' };
  if (input.isRunning) return { kind: 'local_stop' };
  if (input.status === 'backlog' || input.status === 'in_progress') return { kind: 'local_start' };
  return { kind: 'none' };
}

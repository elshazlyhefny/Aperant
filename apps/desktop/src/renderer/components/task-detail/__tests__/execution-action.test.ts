import { describe, expect, it } from 'vitest';
import { type ExecutionActionInput, selectExecutionAction } from '../execution-action';

const baseInput: ExecutionActionInput = {
  status: 'in_progress',
  isDaemonRun: false,
  isRunning: false,
  isStuck: false,
  isIncomplete: false
};

const nonExecutableInputs: Array<{ name: string } & Pick<ExecutionActionInput, 'status' | 'reviewReason'>> = [
  { name: 'done', status: 'done' },
  { name: 'error', status: 'error' },
  { name: 'human_review without a reason', status: 'human_review' },
  { name: 'human_review with a stopped reason', status: 'human_review', reviewReason: 'stopped' },
  { name: 'ai_review', status: 'ai_review' },
  { name: 'queue', status: 'queue' },
  { name: 'pr_created', status: 'pr_created' }
];

describe('selectExecutionAction', () => {
  it('selects daemon stop over stuck', () => {
    expect(
      selectExecutionAction({ ...baseInput, isDaemonRun: true, isStuck: true, isRunning: true })
    ).toEqual({ kind: 'daemon_stop' });
  });

  it('selects daemon stop over incomplete', () => {
    expect(
      selectExecutionAction({ ...baseInput, isDaemonRun: true, isIncomplete: true, isRunning: true })
    ).toEqual({ kind: 'daemon_stop' });
  });

  it('selects daemon stop over account_required', () => {
    expect(
      selectExecutionAction({
        ...baseInput,
        isDaemonRun: true,
        reviewReason: 'account_required',
        isRunning: true
      })
    ).toEqual({ kind: 'daemon_stop' });
  });

  it('selects daemon stop over running', () => {
    expect(selectExecutionAction({ ...baseInput, isDaemonRun: true, isRunning: true })).toEqual({
      kind: 'daemon_stop'
    });
  });

  it('selects recover for a stuck task', () => {
    expect(selectExecutionAction({ ...baseInput, isStuck: true, isRunning: true })).toEqual({
      kind: 'recover'
    });
  });

  it('selects recover over incomplete', () => {
    expect(selectExecutionAction({ ...baseInput, isStuck: true, isIncomplete: true })).toEqual({
      kind: 'recover'
    });
  });

  it('selects resume for incomplete human review', () => {
    expect(
      selectExecutionAction({ ...baseInput, status: 'human_review', isIncomplete: true })
    ).toEqual({ kind: 'resume' });
  });

  it('selects resume for account_required', () => {
    expect(
      selectExecutionAction({ ...baseInput, status: 'human_review', reviewReason: 'account_required' })
    ).toEqual({ kind: 'resume' });
  });

  it('selects resume over running', () => {
    expect(
      selectExecutionAction({ ...baseInput, isRunning: true, reviewReason: 'account_required' })
    ).toEqual({ kind: 'resume' });
  });

  it('selects local stop for a running task', () => {
    expect(selectExecutionAction({ ...baseInput, isRunning: true })).toEqual({ kind: 'local_stop' });
  });

  it('selects local start for a backlog task', () => {
    expect(selectExecutionAction({ ...baseInput, status: 'backlog' })).toEqual({ kind: 'local_start' });
  });

  it('selects local start for an in-progress task that is not running', () => {
    expect(selectExecutionAction(baseInput)).toEqual({ kind: 'local_start' });
  });

  it.each(nonExecutableInputs)('selects none for $name', ({ name: _name, ...overrides }) => {
    expect(selectExecutionAction({ ...baseInput, ...overrides })).toEqual({ kind: 'none' });
  });
});

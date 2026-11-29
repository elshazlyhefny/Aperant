/**
 * @vitest-environment jsdom
 *
 * zeenha fork: the card explains the active owner's decision without inspecting
 * the queue or providers itself, and dependency links stay in the project.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import enTasks from '../../../shared/i18n/locales/en/tasks.json';
import type { Task } from '../../../shared/types';
import type { QueuedTaskDiagnostic, QueueWaitDiagnosticsResult } from '../../../shared/types/task-queue';
import { formatUntil } from '../../lib/format-queue-time';
import { useTaskQueueStore } from '../../stores/task-queue-store';
import { useTaskStore } from '../../stores/task-store';
import { TaskCard } from '../TaskCard';
import { TooltipProvider } from '../ui/tooltip';

const i18n = createInstance();
const wait = enTasks.queueWait;
const now = new Date('2026-01-01T12:00:00Z');
const badgeId = 'task-card-queue-wait';
const blockerId = 'task-card-queue-wait-blocker';
const fallbackId = 'task-card-dependency-hold';

beforeAll(async () => {
  await i18n.init({ lng: 'en', defaultNS: 'tasks', resources: { en: { tasks: enTasks } } });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useTaskQueueStore.setState({ statesByProject: {}, diagnosticsByProject: {} });
  useTaskStore.setState({ tasks: [] });
});

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'queued', specId: '001-queued', projectId: 'p1', title: 'Queued task', description: '',
    status: 'queue', subtasks: [], logs: [], createdAt: now, updatedAt: now,
    ...overrides,
  };
}

function diagnostic(primary: QueuedTaskDiagnostic['primary'], extras: Partial<QueuedTaskDiagnostic> = {}): QueuedTaskDiagnostic {
  return { taskId: 'queued', projectId: 'p1', primary, reasons: [primary], ...extras };
}

function snapshot(...tasks: QueuedTaskDiagnostic[]): QueueWaitDiagnosticsResult {
  return {
    state: 'ok',
    snapshot: {
      version: 1, projectId: 'p1', owner: { kind: 'daemon', label: 'daemon' },
      evaluatedAt: now.getTime(), maxParallelTasks: 3, inProgressCount: 3, tasks,
    },
  };
}

function seed(result: QueueWaitDiagnosticsResult, capacityBlockedReason?: string) {
  useTaskQueueStore.getState().setState({
    projectId: 'p1', maxParallelTasks: 3, inProgressCount: 3,
    queuedTaskIds: ['queued'], skippedTaskIds: [], waitDiagnostics: result, capacityBlockedReason,
  });
}

function renderCard(task: Task = makeTask()) {
  const onClick = vi.fn();
  const onOpenTask = vi.fn();
  const ui = (currentTask: Task) => (
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>
        <TaskCard task={currentTask} onClick={onClick} onOpenTask={onOpenTask} />
      </TooltipProvider>
    </I18nextProvider>
  );
  const { rerender } = render(ui(task));
  return { onClick, onOpenTask, rerenderCard: (nextTask: Task) => rerender(ui(nextTask)) };
}

function openDetails(reason: string) {
  const badge = screen.getByTestId(badgeId);
  expect(badge).toHaveAttribute('data-reason', reason);
  const trigger = within(badge).getByRole('button');
  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  return screen.getByRole('dialog');
}

describe('TaskCard queue wait diagnostics', () => {
  it('opens either dependency in the same project without opening the queued card', () => {
    const first = makeTask({ id: 'first', title: 'First dependency', status: 'error' });
    const second = makeTask({ id: 'second', title: 'Second dependency', status: 'backlog' });
    const foreign = { ...first, projectId: 'p2', title: 'Different project dependency' };
    const queued = makeTask({ metadata: { taskDependencies: [first.id, second.id] } });
    useTaskStore.setState({ tasks: [foreign, queued, first, second] });
    seed(snapshot(diagnostic('dependencies', {
      blockers: [
        { taskId: first.id, title: first.title, reason: 'failed' },
        { taskId: second.id, title: second.title, reason: 'not_finished' },
      ],
    })));

    const { onClick, onOpenTask } = renderCard(queued);
    const details = openDetails('dependencies');
    expect(details).toHaveTextContent(wait.blockersTitle);
    expect(details).toHaveTextContent(enTasks.dependencies.reason.failed);
    expect(details).toHaveTextContent(enTasks.dependencies.reason.not_finished);
    expect(within(details).getAllByText(wait.actionNeeded)).toHaveLength(1);
    expect(within(details).getAllByTestId(blockerId)).toHaveLength(2);
    fireEvent.click(within(details).getByText(wait.blockersTitle));
    fireEvent.click(within(details).getByRole('button', { name: first.title }));
    expect(onOpenTask).toHaveBeenCalledExactlyOnceWith(first);
    expect(onClick).not.toHaveBeenCalled();

    fireEvent.click(within(openDetails('dependencies')).getByRole('button', { name: second.title }));
    expect(onOpenTask).toHaveBeenNthCalledWith(2, second);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('does not link a blocker found only in another project', () => {
    const foreign = makeTask({ id: 'missing', projectId: 'p2', title: 'Another project' });
    useTaskStore.setState({ tasks: [foreign] });
    seed(snapshot(diagnostic('dependencies', {
      blockers: [{ taskId: foreign.id, title: 'Missing dependency', reason: 'missing' }],
    })));
    const { onOpenTask } = renderCard();
    const details = openDetails('dependencies');
    expect(within(details).getByText('Missing dependency')).toBeInTheDocument();
    expect(details).toHaveTextContent(enTasks.dependencies.reason.missing);
    expect(details).toHaveTextContent(wait.actionNeeded);
    expect(within(details).queryByRole('button')).not.toBeInTheDocument();
    expect(onOpenTask).not.toHaveBeenCalled();
  });

  it('shows the owner, parallel count, and hints for every applicable reason', () => {
    seed(snapshot(diagnostic('parallel_limit', { reasons: ['parallel_limit', 'account_capacity'] })));
    renderCard();
    const details = openDetails('parallel_limit');
    expect(details).toHaveTextContent(wait.ownerLabel.daemon);
    expect(details).toHaveTextContent('3 of 3 parallel slots in use');
    expect(details).toHaveTextContent(wait.reasons.parallel_limit.hint);
    expect(details).toHaveTextContent(wait.reasons.account_capacity.hint);
  });

  it.each([
    ['known_reset', wait.retry.known_reset],
    ['estimated_backoff', wait.retry.estimated_backoff],
    ['unavailable', wait.retry.unavailable],
  ] as const)('shows the %s retry label', (retryKind, label) => {
    const retryAt = now.getTime();
    seed(snapshot(diagnostic('account_capacity', { retryKind, ...(retryKind === 'unavailable' ? {} : { retryAt }) })));
    renderCard();
    const details = openDetails('account_capacity');
    expect(details).toHaveTextContent(label.replace('{{time}}', formatUntil(retryAt, 'en')));
    for (const [otherKind, otherLabel] of Object.entries(wait.retry)) {
      if (otherKind !== retryKind) expect(details).not.toHaveTextContent(otherLabel.split(' {{time}}')[0]);
    }
  });

  it.each([
    ['diagnostics_stale', wait.state.stale, wait.state.details.token_mismatch,
      { state: 'diagnostics_stale', projectId: 'p1', detail: 'token_mismatch' }],
    ['owner_unavailable', wait.state.unavailable, wait.state.details.no_snapshot,
      { state: 'owner_unavailable', projectId: 'p1', detail: 'no_snapshot' }],
    ['not_evaluated', wait.state.notEvaluated, wait.state.notEvaluatedHint, snapshot()],
  ] as const)('shows %s instead of guessing about readiness or dependencies', (reason, label, hint, result) => {
    seed(result);
    renderCard(makeTask({ metadata: { taskDependencies: ['missing'] } }));
    expect(screen.getByTestId(badgeId)).toHaveTextContent(label);
    expect(screen.queryByTestId(fallbackId)).not.toBeInTheDocument();
    expect(openDetails(reason)).toHaveTextContent(hint);
    expect(document.body).not.toHaveTextContent(/\bready\b|starts next/i);
  });

  it('ignores raw capacity errors and owner tokens and makes no IPC calls', () => {
    const invoke = vi.fn();
    // Treat any electronAPI method name as a mock, including future methods.
    vi.stubGlobal('electronAPI', new Proxy({}, { get: () => invoke }));
    const secret = 'sk-' + 'fake-queue-capacity-error';
    const ownerToken = 'fake-queue-owner-token';
    const result = snapshot(diagnostic('account_capacity'));
    if (result.state === 'ok') result.snapshot.owner.token = ownerToken;
    seed(result, secret);

    renderCard();
    openDetails('account_capacity');
    expect(document.body).not.toHaveTextContent(secret);
    expect(document.body).not.toHaveTextContent(ownerToken);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('uses the local dependency badge only until an owner result arrives', () => {
    renderCard(makeTask({ metadata: { taskDependencies: ['missing'] } }));
    expect(screen.getByTestId(fallbackId)).toBeInTheDocument();
    expect(screen.queryByTestId(badgeId)).not.toBeInTheDocument();

    act(() => seed(snapshot(diagnostic('parallel_limit'))));
    expect(screen.queryByTestId(fallbackId)).not.toBeInTheDocument();
    expect(screen.getByTestId(badgeId)).toHaveAttribute('data-reason', 'parallel_limit');
  });

  it('does not reuse another project’s diagnostic for the same task id', () => {
    seed(snapshot(diagnostic('account_capacity')));
    const task = makeTask();
    const { rerenderCard } = renderCard(task);
    expect(screen.getByTestId(badgeId)).toHaveAttribute('data-reason', 'account_capacity');
    rerenderCard({ ...task, projectId: 'p2' });
    expect(screen.queryByTestId(badgeId)).not.toBeInTheDocument();
  });

  it.each([
    { status: 'backlog' },
    { metadata: { archivedAt: now.toISOString() } },
  ] satisfies Partial<Task>[])('hides diagnostics for an inactive card: %o', (overrides) => {
    seed(snapshot(diagnostic('parallel_limit')));
    renderCard(makeTask(overrides));
    expect(screen.queryByTestId(badgeId)).not.toBeInTheDocument();
  });
});

/**
 * @vitest-environment jsdom
 *
 * zeenha fork: Human Review shows stopped tasks apart from finished ones, bulk PR
 * leaves the stopped ones out, and a drag to In Progress waits for a running task
 * that touches the same files.
 */
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

type DragHandler = (event: unknown) => unknown;
const dnd: { onDragEnd?: DragHandler; onDragOver?: DragHandler } = {};
vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: (props: { children: ReactNode; onDragEnd: DragHandler; onDragOver: DragHandler }) => {
      dnd.onDragEnd = props.onDragEnd;
      dnd.onDragOver = props.onDragOver;
      return props.children;
    },
  };
});

const persistTaskStatus = vi.fn();
vi.mock('../../stores/task-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/task-store')>();
  return {
    ...actual,
    persistTaskStatus: (...a: unknown[]) => persistTaskStatus(...a),
    isQueueAtCapacity: () => false,
  };
});
vi.mock('../PhaseProgressIndicator', () => ({ PhaseProgressIndicator: () => null }));
vi.mock('../../hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

const bulkPRTasks = vi.fn();
vi.mock('../BulkPRDialog', () => ({
  BulkPRDialog: ({ open, tasks }: { open: boolean; tasks: { id: string }[] }) => {
    if (open) bulkPRTasks(tasks.map((t) => t.id));
    return null;
  },
}));

import { KanbanBoard } from '../KanbanBoard';
import { ViewStateProvider } from '../../contexts/ViewStateContext';
import { TooltipProvider } from '../ui/tooltip';
import { useTaskStore } from '../../stores/task-store';

beforeAll(() => {
  if (!('ResizeObserver' in globalThis)) {
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    };
  }
});

const makeTask = (id: string, status: string, o: Record<string, unknown> = {}) =>
  ({
    id, specId: id, projectId: 'p1', title: `Title ${id}`, description: '', status,
    subtasks: [], logs: [], createdAt: new Date(0), updatedAt: new Date(0), ...o,
  }) as never;

function renderBoard(tasks: unknown[]) {
  useTaskStore.setState({ tasks: tasks as never[], taskOrder: null });
  render(
    <TooltipProvider>
      <ViewStateProvider>
        <KanbanBoard tasks={tasks as never[]} onTaskClick={vi.fn()} />
      </ViewStateProvider>
    </TooltipProvider>
  );
}

const drop = (active: string, over: string) =>
  act(async () => {
    await dnd.onDragEnd?.({ active: { id: active }, over: { id: over } });
  });

const review = [
  makeTask('done1', 'human_review', { reviewReason: 'completed', createdAt: new Date(5) }),
  makeTask('login', 'human_review', { reviewReason: 'account_required', createdAt: new Date(4) }),
  makeTask('plan', 'human_review', { reviewReason: 'plan_review', createdAt: new Date(3) }),
  makeTask('failed', 'human_review', { reviewReason: 'errors', createdAt: new Date(2) }),
];

const position = (text: string) => document.body.textContent?.indexOf(text) ?? -1;

beforeEach(() => {
  localStorage.clear();
  persistTaskStatus.mockReset().mockResolvedValue({ success: true });
  bulkPRTasks.mockReset();
});

describe('Human Review sections', () => {
  it('lists stopped tasks above finished ones, each section with its count', () => {
    renderBoard(review);
    expect(screen.getByTestId('review-group-stopped')).toHaveTextContent('kanban.reviewGroups.stopped2');
    expect(screen.getByTestId('review-group-ready')).toHaveTextContent('kanban.reviewGroups.ready2');
    const order = ['reviewGroups.stopped', 'Title login', 'Title failed', 'reviewGroups.ready', 'Title done1', 'Title plan'];
    const positions = order.map(position);
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('hides an empty section', () => {
    renderBoard([review[0]]);
    expect(screen.queryByTestId('review-group-stopped')).not.toBeInTheDocument();
    expect(screen.getByTestId('review-group-ready')).toBeInTheDocument();
  });

  it('says on the card that the account needs attention', () => {
    renderBoard(review);
    expect(screen.getAllByTestId('task-card-account-required')).toHaveLength(1);
  });

  it('reorders inside a section but not across sections', async () => {
    renderBoard(review);
    await drop('failed', 'done1');
    expect(useTaskStore.getState().taskOrder?.human_review ?? []).toEqual([]);
    await drop('plan', 'done1');
    expect(useTaskStore.getState().taskOrder?.human_review).toEqual(['login', 'failed', 'plan', 'done1']);
    expect(position('Title plan')).toBeLessThan(position('Title done1'));
  });

  it('leaves stopped tasks out of bulk PR and says how many', () => {
    renderBoard(review);
    for (const checkbox of screen.getAllByLabelText('kanban.selectAll')) {
      if (!(checkbox as HTMLButtonElement).disabled) fireEvent.click(checkbox);
    }
    expect(screen.getByTestId('bulk-pr-skipped-note')).toBeInTheDocument();
    fireEvent.click(screen.getByText('kanban.createPRs'));
    expect(bulkPRTasks).toHaveBeenLastCalledWith(['done1', 'plan']);
  });

  it('disables bulk PR when only stopped tasks are selected', () => {
    renderBoard([review[1]]);
    for (const checkbox of screen.getAllByLabelText('kanban.selectAll')) {
      if (!(checkbox as HTMLButtonElement).disabled) fireEvent.click(checkbox);
    }
    expect(screen.getByText('kanban.createPRs').closest('button')).toBeDisabled();
  });
});

describe('dragging to In Progress', () => {
  const files = (name: string) => ({ metadata: { affectedFiles: [name] } });

  it('queues a task that touches a running task\'s files and starts any other', async () => {
    renderBoard([
      makeTask('run', 'in_progress', files('page.vue')),
      makeTask('same', 'backlog', files('page.vue')),
      makeTask('other', 'backlog', files('other.vue')),
    ]);
    await drop('same', 'in_progress');
    expect(persistTaskStatus).toHaveBeenLastCalledWith('same', 'queue');
    await drop('other', 'in_progress');
    expect(persistTaskStatus).toHaveBeenLastCalledWith('other', 'in_progress');
  });
});

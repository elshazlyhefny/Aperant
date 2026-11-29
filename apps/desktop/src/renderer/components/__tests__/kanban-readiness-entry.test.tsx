/**
 * @vitest-environment jsdom
 *
 * zeenha fork: the board offers the read-only readiness check: a prompt on an empty
 * board, a small header button once tasks exist, and nothing without the callback.
 */
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
  Trans: ({ children }: { children: unknown }) => children,
}));
vi.mock('../../hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { KanbanBoard } from '../KanbanBoard';
import { ViewStateProvider } from '../../contexts/ViewStateContext';
import { TooltipProvider } from '../ui/tooltip';
import { useTaskStore } from '../../stores/task-store';

beforeAll(() => {
  for (const name of ['ResizeObserver', 'IntersectionObserver']) {
    (globalThis as Record<string, unknown>)[name] = class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    };
  }
});

const task = {
  id: '001-a',
  specId: '001-a',
  projectId: 'p1',
  title: 'task a',
  description: '',
  status: 'backlog',
  subtasks: [],
  logs: [],
  createdAt: new Date(),
  updatedAt: new Date(),
} as never;

function renderBoard(tasks: never[], onOpenReadiness?: () => void) {
  return render(
    <TooltipProvider>
      <ViewStateProvider>
        <KanbanBoard tasks={tasks} onTaskClick={vi.fn()} onNewTaskClick={vi.fn()} onOpenReadiness={onOpenReadiness} />
      </ViewStateProvider>
    </TooltipProvider>
  );
}

beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    getTaskQueueState: vi.fn().mockResolvedValue({ success: false }),
  };
});

describe('KanbanBoard readiness entry', () => {
  it('shows the readiness prompt on an empty board', () => {
    useTaskStore.setState({ tasks: [] });
    const onOpenReadiness = vi.fn();
    renderBoard([], onOpenReadiness);
    const prompt = screen.getByTestId('readiness-first-task-prompt');
    expect(prompt).toHaveTextContent('tasks:readiness.openFirstTask');
    expect(screen.queryByTestId('readiness-header-button')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'tasks:readiness.open' }));
    expect(onOpenReadiness).toHaveBeenCalledTimes(1);
  });

  it('shows a header button once the project has tasks', () => {
    useTaskStore.setState({ tasks: [task] });
    const onOpenReadiness = vi.fn();
    renderBoard([task], onOpenReadiness);
    expect(screen.queryByTestId('readiness-first-task-prompt')).toBeNull();
    const button = screen.getByTestId('readiness-header-button');
    expect(button).toHaveAccessibleName('tasks:readiness.headerButton');
    fireEvent.click(button);
    expect(onOpenReadiness).toHaveBeenCalledTimes(1);
  });

  it.each([[[]], [[task]]])('renders neither entry without the callback', (tasks: never[]) => {
    useTaskStore.setState({ tasks });
    renderBoard(tasks);
    expect(screen.queryByTestId('readiness-first-task-prompt')).toBeNull();
    expect(screen.queryByTestId('readiness-header-button')).toBeNull();
  });
});

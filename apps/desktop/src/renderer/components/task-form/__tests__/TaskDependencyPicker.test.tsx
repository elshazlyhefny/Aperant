/**
 * @vitest-environment jsdom
 *
 * zeenha fork: dependency picker adds/removes dependencies and shows the
 * cycle message before saving.
 */
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { title?: string; path?: string; titles?: string; count?: number }) => {
      if (opts?.titles !== undefined) return `${key}:${opts.count}:${opts.titles}`;
      const detail = opts?.title ?? opts?.path;
      return detail ? `${key}:${detail}` : key;
    },
    i18n: { language: 'en' },
  }),
}));

import { TaskDependencyPicker } from '../TaskDependencyPicker';
import type { Task } from '../../../../shared/types';

function mk(id: string, title: string, deps?: string[]): Task {
  return {
    id,
    specId: `spec-${id}`,
    projectId: 'p',
    title,
    description: '',
    status: 'backlog',
    subtasks: [],
    logs: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    metadata: deps ? { taskDependencies: deps } : undefined,
  } as Task;
}

function Harness({
  tasks,
  excludeTaskId,
  initialValue = [],
  unavailableIds,
}: {
  tasks: Task[];
  excludeTaskId?: string;
  initialValue?: string[];
  unavailableIds?: string[];
}) {
  const [value, setValue] = useState<string[]>(initialValue);
  return (
    <TaskDependencyPicker
      value={value}
      onChange={setValue}
      tasks={tasks}
      excludeTaskId={excludeTaskId}
      unavailableIds={unavailableIds}
    />
  );
}

describe('TaskDependencyPicker', () => {
  it('adds and removes a dependency', () => {
    render(<Harness tasks={[mk('a', 'Alpha'), mk('b', 'Beta')]} excludeTaskId="a" />);
    expect(screen.queryByLabelText('tasks:dependencies.add:Alpha')).toBeNull();
    fireEvent.click(screen.getByLabelText('tasks:dependencies.add:Beta'));
    expect(screen.getByLabelText('tasks:dependencies.remove:Beta')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('tasks:dependencies.remove:Beta'));
    expect(screen.getByText('tasks:dependencies.none')).toBeInTheDocument();
  });

  it('does not warn about a missing selection by default', () => {
    render(<TaskDependencyPicker tasks={[]} value={['x']} onChange={vi.fn()} />);
    expect(screen.getByLabelText('tasks:dependencies.remove:x')).toBeInTheDocument();
    expect(screen.getByText('x').parentElement).not.toHaveAttribute('data-unavailable');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('marks an unavailable selection and clears the warning when it is removed', () => {
    render(<Harness tasks={[]} initialValue={['x']} unavailableIds={['x']} />);
    expect(screen.getByRole('alert')).toHaveTextContent('tasks:dependencies.restoredUnavailable:1:x');
    expect(screen.getByText('x').parentElement).toHaveAttribute('data-unavailable', 'true');

    fireEvent.click(screen.getByLabelText('tasks:dependencies.remove:x'));
    expect(screen.queryByText('x')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('uses matched task titles and only lists unavailable IDs that are selected', () => {
    render(
      <Harness
        tasks={[mk('a', 'Alpha'), mk('b', 'Beta')]}
        initialValue={['spec-a', 'x', 'b']}
        unavailableIds={['spec-a', 'x', 'unselected']}
      />
    );
    expect(screen.getByRole('alert')).toHaveTextContent('tasks:dependencies.restoredUnavailable:2:Alpha, x');
    expect(screen.getByText('Beta').parentElement).not.toHaveAttribute('data-unavailable');
  });

  it('shows the cycle message and does not add', () => {
    render(<Harness tasks={[mk('a', 'Alpha'), mk('b', 'Beta', ['a'])]} excludeTaskId="a" />);
    fireEvent.click(screen.getByLabelText('tasks:dependencies.add:Beta'));
    expect(screen.getByRole('alert')).toHaveTextContent('tasks:dependencies.cycleError');
    expect(screen.getByText('tasks:dependencies.none')).toBeInTheDocument();
  });
});

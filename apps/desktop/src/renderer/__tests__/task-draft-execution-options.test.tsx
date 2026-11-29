/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Task, TaskDraft, TaskMetadata } from '../../shared/types';
import { TaskCreationWizard } from '../components/TaskCreationWizard';
import { TooltipProvider } from '../components/ui/tooltip';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../components/AgentProfileSelector', () => ({
  AgentProfileSelector: () => null,
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const DRAFT_KEY = 'task-creation-draft-p';
const executionOptions = {
  baseBranch: 'feature/x',
  useWorktree: false,
  taskDependencies: ['001-dep'],
};

// zeenha fork: Seed storage directly because the wizard has no worktree toggle.
function seedDraft(overrides: Partial<TaskDraft>) {
  const draft: TaskDraft = {
    projectId: 'p',
    title: '',
    description: '',
    category: '',
    priority: '',
    complexity: '',
    impact: '',
    model: '',
    thinkingLevel: '',
    images: [],
    referencedFiles: [],
    savedAt: new Date(),
    ...overrides,
  };
  localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
}

function stubCreateTask() {
  const create = vi.fn(
    async (projectId: string, title: string, description: string, metadata?: TaskMetadata) => {
      const task: Task = {
        id: 't',
        projectId,
        specId: '001-test',
        status: 'backlog',
        title,
        description,
        metadata,
        subtasks: [],
        logs: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      return { success: true, data: task };
    }
  );
  vi.stubGlobal('electronAPI', { createTask: create });
  return create;
}

function renderWizard() {
  return render(
    <TooltipProvider>
      <TaskCreationWizard projectId="p" open onOpenChange={() => undefined} />
    </TooltipProvider>
  );
}

function enterDescription(description: string) {
  fireEvent.change(screen.getByPlaceholderText('tasks:wizard.descriptionPlaceholder'), {
    target: { value: description },
  });
}

function expectDefaultExecutionOptions(metadata: TaskMetadata | undefined) {
  expect(metadata).toBeDefined();
  expect(metadata).not.toHaveProperty('baseBranch');
  expect(metadata).not.toHaveProperty('useWorktree');
  expect(metadata).not.toHaveProperty('taskDependencies');
}

it('submits restored branch, worktree and dependencies after closing and reopening', async () => {
  seedDraft({ description: 'Do it', ...executionOptions });
  const create = stubCreateTask();
  const first = renderWizard();
  fireEvent.click(screen.getByRole('button', { name: 'common:buttons.cancel' }));
  first.unmount();

  renderWizard();
  fireEvent.click(screen.getByRole('button', { name: 'tasks:wizard.createTask' }));
  await waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0][3]).toMatchObject(executionOptions);
}, 20000);

it('retains a draft that contains only worktree and dependency choices', async () => {
  const options = { useWorktree: false, taskDependencies: ['001-dep'] };
  seedDraft(options);
  const create = stubCreateTask();
  const first = renderWizard();
  fireEvent.click(screen.getByRole('button', { name: 'common:buttons.cancel' }));
  first.unmount();
  expect(JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null')).toMatchObject(options);

  renderWizard();
  enterDescription('Do it');
  fireEvent.click(screen.getByRole('button', { name: 'tasks:wizard.createTask' }));
  await waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0][3]).toMatchObject(options);
}, 20000);

it('stores the inherited branch as the project-default sentinel', () => {
  stubCreateTask();
  renderWizard();
  enterDescription('Use the project default');
  fireEvent.click(screen.getByRole('button', { name: 'common:buttons.cancel' }));
  expect(JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null')).toMatchObject({
    baseBranch: '__project_default__',
  });
}, 20000);

it('submits a legacy draft with default execution options', async () => {
  seedDraft({ description: 'Legacy' });
  const create = stubCreateTask();
  renderWizard();
  fireEvent.click(screen.getByRole('button', { name: 'tasks:wizard.createTask' }));
  await waitFor(() => expect(create).toHaveBeenCalledOnce());
  expectDefaultExecutionOptions(create.mock.calls[0][3]);
}, 20000);

it('does not carry execution options into a fresh task after a successful submit', async () => {
  seedDraft({ description: 'Do it', ...executionOptions });
  const create = stubCreateTask();
  const first = renderWizard();
  fireEvent.click(screen.getByRole('button', { name: 'tasks:wizard.createTask' }));
  await waitFor(() => expect(localStorage.getItem(DRAFT_KEY)).toBeNull());
  expect(create).toHaveBeenCalledOnce();
  expect(create.mock.calls[0][3]).toMatchObject(executionOptions);
  first.unmount();

  renderWizard();
  enterDescription('A fresh task');
  fireEvent.click(screen.getByRole('button', { name: 'tasks:wizard.createTask' }));
  await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  expectDefaultExecutionOptions(create.mock.calls[1][3]);
}, 20000);

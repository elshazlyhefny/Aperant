/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROJECT_SETTINGS, PROJECT_DEFAULT_BRANCH } from '../../shared/constants';
import type { ElectronAPI, GitBranchDetail, IPCResult, Project, Task, TaskDraft } from '../../shared/types';
import { TaskCreationWizard } from '../components/TaskCreationWizard';
import { TooltipProvider } from '../components/ui/tooltip';
import { useProjectStore } from '../stores/project-store';
import { loadDraft, saveDraft, useTaskStore } from '../stores/task-store';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: { title?: string }) =>
      options?.title ? `${key}:${options.title}` : key,
    i18n: { language: 'en' },
  }),
}));

const BRANCH_WARNING = 'tasks:wizard.gitOptions.restoredBranchUnavailable';
const DEPENDENCY_WARNING = 'tasks:dependencies.restoredUnavailable';
const DEFAULT_BRANCH_OPTION = 'tasks:wizard.gitOptions.useProjectDefaultWithBranch';
const DESCRIPTION = 'Update the project documentation';
const branches: GitBranchDetail[] = ['main', 'feature/x'].map((name) => ({
  name,
  displayName: name,
  type: 'local',
}));

function project(id: string): Project {
  return {
    id,
    name: id,
    path: `./projects/${id}`,
    autoBuildPath: '.auto-claude',
    settings: DEFAULT_PROJECT_SETTINGS,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function task(id: string, title: string, projectId = 'p'): Task {
  return {
    id,
    specId: `spec-${id}`,
    projectId,
    title,
    description: '',
    status: 'backlog',
    subtasks: [],
    logs: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function seedDraft(choices: Partial<TaskDraft> = {}) {
  saveDraft({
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
    ...choices,
  });
}

function stubElectronAPI() {
  const api = {
    getGitBranchesWithInfo: vi.fn<ElectronAPI['getGitBranchesWithInfo']>()
      .mockResolvedValue({ success: true, data: branches }),
    getProjectEnv: vi.fn<ElectronAPI['getProjectEnv']>().mockResolvedValue({ success: false }),
    detectMainBranch: vi.fn<ElectronAPI['detectMainBranch']>()
      .mockResolvedValue({ success: true, data: 'main' }),
    onGitBranchesUpdated: vi.fn<ElectronAPI['onGitBranchesUpdated']>(() => vi.fn()),
    createTask: vi.fn<ElectronAPI['createTask']>(async (projectId, title, description, metadata) => ({
      success: true,
      data: { ...task('created', title, projectId), description, metadata },
    })),
  };
  vi.stubGlobal('electronAPI', api);
  return api;
}

function deferBranchList() {
  let resolve!: (result: IPCResult<GitBranchDetail[]>) => void;
  const promise = new Promise<IPCResult<GitBranchDetail[]>>((done) => { resolve = done; });
  return { promise, resolve };
}

function wizard(projectId = 'p', open = true, onOpenChange = vi.fn()) {
  return (
    <TooltipProvider>
      <TaskCreationWizard projectId={projectId} open={open} onOpenChange={onOpenChange} />
    </TooltipProvider>
  );
}

const gitOptions = () => screen.getByRole('button', { name: /tasks:wizard\.gitOptions\.title/ });
const baseBranch = () => screen.getByRole('combobox', { name: 'tasks:wizard.gitOptions.baseBranchLabel' });
const removeDependency = (title: string) => screen.getByRole('button', { name: `tasks:dependencies.remove:${title}` });
const addDependency = (title: string) => fireEvent.click(screen.getByRole('button', { name: `tasks:dependencies.add:${title}` }));
const description = () => screen.getByPlaceholderText('tasks:wizard.descriptionPlaceholder');

// The full wizard render can exceed Vitest's 5000ms default under load, so these
// tests use the same 20000ms timeout as task-agent-form.test.tsx.
describe('TaskCreationWizard draft restore', { timeout: 20000 }, () => {
  const prerequisite = task('t1', 'Prerequisite');
  let api: ReturnType<typeof stubElectronAPI>;

  beforeEach(() => {
    useProjectStore.setState({ projects: [project('p'), project('q')] });
    useTaskStore.setState({ tasks: [prerequisite], isLoading: false });
    api = stubElectronAPI();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('restores a selected prerequisite and description after cancelling and reopening', async () => {
    const onOpenChange = vi.fn();
    const first = render(wizard('p', true, onOpenChange));
    addDependency(prerequisite.title);
    fireEvent.change(description(), { target: { value: DESCRIPTION } });
    fireEvent.click(screen.getByRole('button', { name: 'common:buttons.cancel' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(loadDraft('p')).toMatchObject({
      baseBranch: PROJECT_DEFAULT_BRANCH,
      taskDependencies: [prerequisite.id],
    });
    first.unmount();

    render(wizard());
    expect(await screen.findByText('tasks:wizard.draftRestored')).toBeInTheDocument();
    expect(description()).toHaveValue(DESCRIPTION);
    expect(removeDependency(prerequisite.title)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('expands Git options when restoring an available branch from a branch-only draft', async () => {
    seedDraft({ baseBranch: 'feature/x' });
    render(wizard());

    expect(gitOptions()).toHaveAttribute('aria-expanded', 'true');
    expect(gitOptions()).toHaveTextContent('feature/x');
    await waitFor(() => expect(baseBranch()).toBeEnabled());
    expect(baseBranch()).toHaveTextContent('feature/x');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('restores a legacy draft with no prerequisites and the project default branch', async () => {
    seedDraft({ description: DESCRIPTION });
    render(wizard());

    expect(description()).toHaveValue(DESCRIPTION);
    expect(screen.getByText('tasks:dependencies.none')).toBeInTheDocument();
    expect(gitOptions()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(gitOptions());
    await waitFor(() => expect(baseBranch()).toHaveTextContent(DEFAULT_BRANCH_OPTION));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps drafts isolated across project switches without remounting the wizard', async () => {
    seedDraft({ baseBranch: 'feature/x', taskDependencies: [prerequisite.id] });
    const { rerender } = render(wizard());
    await waitFor(() => expect(baseBranch()).toBeEnabled());
    expect(removeDependency(prerequisite.title)).toBeInTheDocument();

    rerender(wizard('p', false));
    rerender(wizard('q'));
    expect(screen.getByText('tasks:dependencies.none')).toBeInTheDocument();
    expect(screen.queryByText('tasks:wizard.draftRestored')).not.toBeInTheDocument();
    expect(gitOptions()).not.toHaveTextContent('feature/x');
    fireEvent.click(gitOptions());
    await waitFor(() => expect(baseBranch()).toBeEnabled());
    expect(baseBranch()).toHaveTextContent(DEFAULT_BRANCH_OPTION);

    rerender(wizard('q', false));
    rerender(wizard());
    expect(removeDependency(prerequisite.title)).toBeInTheDocument();
    await waitFor(() => expect(baseBranch()).toBeEnabled());
    expect(baseBranch()).toHaveTextContent('feature/x');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('warns about a missing branch but submits the restored branch and prerequisite', async () => {
    seedDraft({ baseBranch: 'gone', description: DESCRIPTION, taskDependencies: [prerequisite.specId] });
    const onOpenChange = vi.fn();
    render(wizard('p', true, onOpenChange));

    expect(await screen.findByText(BRANCH_WARNING)).toHaveAttribute('role', 'alert');
    expect(gitOptions()).toHaveTextContent('gone');
    expect(removeDependency(prerequisite.title)).toBeInTheDocument();
    expect(screen.queryByText(DEPENDENCY_WARNING)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'tasks:wizard.createTask' }));

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(api.createTask).toHaveBeenCalledWith('p', '', DESCRIPTION, expect.objectContaining({
      baseBranch: 'gone',
      taskDependencies: [prerequisite.specId],
    }));
    expect(loadDraft('p')).toBeNull();
  });

  it('clears the missing branch warning when the user selects the project default', async () => {
    seedDraft({ baseBranch: 'gone' });
    render(wizard());

    await screen.findByText(BRANCH_WARNING);
    fireEvent.click(baseBranch());
    fireEvent.click(await screen.findByRole('option', { name: new RegExp(DEFAULT_BRANCH_OPTION) }));
    expect(screen.queryByText(BRANCH_WARNING)).not.toBeInTheDocument();
    expect(gitOptions()).not.toHaveTextContent('gone');
    expect(baseBranch()).toHaveTextContent(DEFAULT_BRANCH_OPTION);
  });

  it('does not warn while the branch list is pending or after it fails', async () => {
    const listing = deferBranchList();
    api.getGitBranchesWithInfo.mockReturnValueOnce(listing.promise);
    seedDraft({ baseBranch: 'gone' });
    render(wizard());

    expect(baseBranch()).toBeDisabled();
    expect(screen.queryByText(BRANCH_WARNING)).not.toBeInTheDocument();
    await act(async () => listing.resolve({ success: false }));
    expect(baseBranch()).toBeEnabled();
    expect(screen.queryByText(BRANCH_WARNING)).not.toBeInTheDocument();
    expect(gitOptions()).toHaveTextContent('gone');
  });

  it('waits for this project’s tasks before warning and keeps the unavailable badge removable', async () => {
    useTaskStore.setState({ tasks: [], isLoading: true });
    seedDraft({ taskDependencies: ['missing-id'] });
    render(wizard());

    expect(removeDependency('missing-id')).toBeInTheDocument();
    expect(screen.queryByText(DEPENDENCY_WARNING)).not.toBeInTheDocument();
    await act(async () => {
      useTaskStore.setState({ tasks: [task('other', 'Other project task', 'q')], isLoading: false });
    });
    expect(screen.queryByText(DEPENDENCY_WARNING)).not.toBeInTheDocument();

    act(() => useTaskStore.setState({ tasks: [] }));
    expect(screen.getByText(DEPENDENCY_WARNING)).toHaveAttribute('role', 'alert');
    expect(screen.getByText('missing-id').parentElement).toHaveAttribute('data-unavailable', 'true');
    fireEvent.click(removeDependency('missing-id'));
    expect(screen.queryByText('missing-id')).not.toBeInTheDocument();
    expect(screen.queryByText(DEPENDENCY_WARNING)).not.toBeInTheDocument();
  });

  it('warns when a restored prerequisite refers to an archived task', async () => {
    useTaskStore.setState({ tasks: [{ ...prerequisite, metadata: { archivedAt: new Date().toISOString() } }] });
    seedDraft({ taskDependencies: [prerequisite.specId] });
    render(wizard());

    expect(await screen.findByText(DEPENDENCY_WARNING)).toHaveAttribute('role', 'alert');
    expect(removeDependency(prerequisite.title)).toBeInTheDocument();
  });

  it('does not warn when a prerequisite added during this session becomes unavailable', async () => {
    render(wizard());
    addDependency(prerequisite.title);
    expect(removeDependency(prerequisite.title)).toBeInTheDocument();

    await act(async () => useTaskStore.setState({ tasks: [] }));
    expect(removeDependency(prerequisite.id)).toBeInTheDocument();
    expect(screen.queryByText(DEPENDENCY_WARNING)).not.toBeInTheDocument();
  });

  it('keeps the branch combobox enabled and its selection intact during background refresh', async () => {
    seedDraft({ baseBranch: 'feature/x' });
    render(wizard());
    await waitFor(() => expect(baseBranch()).toBeEnabled());
    expect(baseBranch()).toHaveTextContent('feature/x');

    const listing = deferBranchList();
    api.getGitBranchesWithInfo.mockReturnValueOnce(listing.promise);
    const [[refresh]] = api.onGitBranchesUpdated.mock.calls;
    act(() => refresh(project('p').path));

    expect(api.getGitBranchesWithInfo).toHaveBeenCalledTimes(2);
    expect(baseBranch()).toBeEnabled();
    expect(baseBranch()).toHaveTextContent('feature/x');
    await act(async () => listing.resolve({ success: true, data: branches }));
    expect(baseBranch()).toBeEnabled();
    expect(baseBranch()).toHaveTextContent('feature/x');
    expect(screen.queryByText(BRANCH_WARNING)).not.toBeInTheDocument();
  });
});

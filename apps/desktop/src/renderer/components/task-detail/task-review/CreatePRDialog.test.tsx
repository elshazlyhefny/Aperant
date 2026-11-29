/**
 * @vitest-environment jsdom
 */
/**
 * CreatePRDialog Tests
 *
 * Tests the Create PR dialog component functionality.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import '../../../../shared/i18n';
import { CreatePRDialog } from './CreatePRDialog';
import type { IPCResult, Task, WorktreeRefreshVerificationResult, WorktreeStatus } from '../../../../shared/types';

// Mock electronAPI
vi.mock('../../../../preload/api', () => ({}));

// Mock window.electronAPI
const mockOpenExternal = vi.fn();
Object.defineProperty(window, 'electronAPI', {
  value: {
    openExternal: mockOpenExternal
  },
  writable: true
});

describe('CreatePRDialog', () => {
  const mockOnOpenChange = vi.fn();
  const mockOnCreatePR = vi.fn();

  const mockTask: Task = {
    id: 'task-123',
    specId: 'spec-123',
    projectId: 'project-123',
    title: 'Implement user authentication',
    description: 'Add login and registration functionality',
    status: 'human_review',
    subtasks: [],
    logs: [],
    createdAt: new Date(),
    updatedAt: new Date()
  };

  const mockWorktreeStatus: WorktreeStatus = {
    exists: true,
    worktreePath: '/path/to/worktree',
    branch: 'auto-claude/implement-user-authentication',
    baseBranch: 'develop',
    commitCount: 5,
    filesChanged: 10,
    additions: 200,
    deletions: 50
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockOnCreatePR.mockResolvedValue({ success: true, prUrl: 'https://github.com/test/pr/1' });
  });

  it('should render dialog when open', async () => {
    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    await waitFor(() => {
      // Check for the dialog title (h2 element)
      expect(screen.getByRole('heading', { name: /create pull request/i })).toBeInTheDocument();
    });
  });

  it('should default PR title to task title', async () => {
    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    await waitFor(() => {
      const titleInput = screen.getByLabelText(/pr title/i);
      expect(titleInput).toHaveValue('Implement user authentication');
    });
  });

  it('should default target branch to worktree base branch', async () => {
    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    await waitFor(() => {
      const branchInput = screen.getByLabelText(/target branch/i);
      expect(branchInput).toHaveValue('develop');
    });
  });

  it('should display source branch info', async () => {
    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('auto-claude/implement-user-authentication')).toBeInTheDocument();
    });
  });

  it('should display commit count and changes', async () => {
    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    await waitFor(() => {
      // Use data-testid for stable test targeting
      const statsContainer = screen.getByTestId('pr-stats-container');
      expect(statsContainer).toBeInTheDocument();

      // Scope assertions to the stats container to avoid accidental matches elsewhere
      const stats = within(statsContainer);
      expect(stats.getByText('5')).toBeInTheDocument(); // commit count
      expect(stats.getByText('+200')).toBeInTheDocument(); // additions
      expect(stats.getByText('-50')).toBeInTheDocument(); // deletions
    });
  });

  it('should call onCreatePR with form values when Create PR is clicked', async () => {
    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    await waitFor(() => {
      expect(screen.getByLabelText(/pr title/i)).toHaveValue('Implement user authentication');
    });

    // Find the submit button (not the heading) - it's the one with "Create Pull Request" text inside a button
    const createButton = screen.getByRole('button', { name: /create pull request/i });
    fireEvent.click(createButton);

    await waitFor(() => {
      expect(mockOnCreatePR).toHaveBeenCalledWith({
        targetBranch: 'develop',
        title: 'Implement user authentication',
        draft: false
      });
    });
  });

  it('should allow modifying PR title before creating', async () => {
    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    await waitFor(() => {
      expect(screen.getByLabelText(/pr title/i)).toHaveValue('Implement user authentication');
    });

    const titleInput = screen.getByLabelText(/pr title/i);
    fireEvent.change(titleInput, { target: { value: 'Custom PR Title' } });

    const createButton = screen.getByRole('button', { name: /create pull request/i });
    fireEvent.click(createButton);

    await waitFor(() => {
      expect(mockOnCreatePR).toHaveBeenCalledWith({
        targetBranch: 'develop',
        title: 'Custom PR Title',
        draft: false
      });
    });
  });

  it('should close dialog when Cancel is clicked', async () => {
    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    const cancelButton = screen.getByRole('button', { name: /cancel/i });
    fireEvent.click(cancelButton);

    await waitFor(() => {
      expect(mockOnOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it('should show success state after PR is created', async () => {
    mockOnCreatePR.mockResolvedValue({
      success: true,
      prUrl: 'https://github.com/test/repo/pull/123'
    });

    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    const createButton = screen.getByRole('button', { name: /create pull request/i });
    fireEvent.click(createButton);

    await waitFor(() => {
      expect(screen.getByText('https://github.com/test/repo/pull/123')).toBeInTheDocument();
    });
  });

  it('should show error state when PR creation fails', async () => {
    mockOnCreatePR.mockResolvedValue({
      success: false,
      error: 'Failed to push branch to remote'
    });

    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    const createButton = screen.getByRole('button', { name: /create pull request/i });
    fireEvent.click(createButton);

    await waitFor(() => {
      expect(screen.getByText('Failed to push branch to remote')).toBeInTheDocument();
    });
  });

  it('should reset form when dialog is reopened', async () => {
    const { rerender } = render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    // Modify the title
    await waitFor(() => {
      expect(screen.getByLabelText(/pr title/i)).toHaveValue('Implement user authentication');
    });

    const titleInput = screen.getByLabelText(/pr title/i);
    fireEvent.change(titleInput, { target: { value: 'Modified Title' } });
    expect(titleInput).toHaveValue('Modified Title');

    // Close dialog
    rerender(
      <CreatePRDialog
        open={false}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    // Reopen dialog
    rerender(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    // Should reset to task title
    await waitFor(() => {
      expect(screen.getByLabelText(/pr title/i)).toHaveValue('Implement user authentication');
    });
  });

  it('should call onCreatePR with draft: true when draft checkbox is checked', async () => {
    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    await waitFor(() => {
      expect(screen.getByLabelText(/pr title/i)).toHaveValue('Implement user authentication');
    });

    // Find and click the draft checkbox
    const draftCheckbox = screen.getByRole('checkbox');
    fireEvent.click(draftCheckbox);

    // Create the PR
    const createButton = screen.getByRole('button', { name: /create pull request/i });
    fireEvent.click(createButton);

    await waitFor(() => {
      expect(mockOnCreatePR).toHaveBeenCalledWith({
        targetBranch: 'develop',
        title: 'Implement user authentication',
        draft: true
      });
    });
  });

  it('should show already exists message when PR already exists', async () => {
    mockOnCreatePR.mockResolvedValue({
      success: true,
      prUrl: 'https://github.com/test/repo/pull/456',
      alreadyExists: true
    });

    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    const createButton = screen.getByRole('button', { name: /create pull request/i });
    fireEvent.click(createButton);

    await waitFor(() => {
      expect(screen.getByText(/already exists/i)).toBeInTheDocument();
      expect(screen.getByText('https://github.com/test/repo/pull/456')).toBeInTheDocument();
    });
  });

  it('should show success state without link when prUrl is undefined', async () => {
    mockOnCreatePR.mockResolvedValue({
      success: true,
      prUrl: undefined
    });

    render(
      <CreatePRDialog
        open={true}
        task={mockTask}
        worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange}
        onCreatePR={mockOnCreatePR}
      />
    );

    const createButton = screen.getByRole('button', { name: /create pull request/i });
    fireEvent.click(createButton);

    await waitFor(() => {
      // Should show success message but no link
      expect(screen.getByText(/created/i)).toBeInTheDocument();
      // Should not have any PR link button (no prUrl to display)
      expect(screen.queryByTestId('pr-link-button')).not.toBeInTheDocument();
    });
  });

  // zeenha fork: refreshing the evidence must never submit the PR on its own.
  describe('verification', () => {
    const api = window.electronAPI as unknown as Record<string, unknown>;
    const create = () => fireEvent.click(screen.getByRole('button', { name: /create pull request/i }));
    const renderDialog = () => render(
      <CreatePRDialog open task={mockTask} worktreeStatus={mockWorktreeStatus}
        onOpenChange={mockOnOpenChange} onCreatePR={mockOnCreatePR} />
    );

    afterEach(() => {
      delete api.refreshWorktreeVerification;
    });

    it('refreshes the chosen target in isolation and requires an explicit retry', async () => {
      mockOnCreatePR.mockResolvedValueOnce({
        success: false, error: 'server error', errorCode: 'VERIFICATION_MISMATCH', verification: { reason: 'base_changed' },
      });
      let finishRefresh: (result: IPCResult<WorktreeRefreshVerificationResult>) => void = () => {
        throw new Error('Refresh did not start');
      };
      const refresh = vi.fn(() => new Promise<IPCResult<WorktreeRefreshVerificationResult>>((resolve) => {
        finishRefresh = resolve;
      }));
      api.refreshWorktreeVerification = refresh;
      renderDialog();
      fireEvent.change(screen.getByLabelText(/target branch/i), { target: { value: 'release/next' } });
      create();

      const alert = await screen.findByRole('alert');
      expect(within(alert).getByText('Nothing was pushed.')).toBeInTheDocument();
      expect(within(alert).getByText(/target branch changed since the last verification/i)).toBeInTheDocument();
      expect(screen.queryByText('server error')).not.toBeInTheDocument();
      const refreshButton = screen.getByRole('button', { name: 'Refresh verification' });
      const retryButton = screen.getByRole('button', { name: 'Retry Create PR' });
      fireEvent.click(refreshButton);
      expect(refresh).toHaveBeenCalledWith(mockTask.id, { targetBranch: 'release/next' });
      expect(screen.getByRole('status')).toHaveTextContent(/running verification/i);
      expect(refreshButton).toBeDisabled();
      expect(retryButton).toBeDisabled();

      finishRefresh({ success: true, data: { state: 'verified_fresh' } });
      await waitFor(() => expect(retryButton).toBeEnabled());
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(mockOnCreatePR).toHaveBeenCalledTimes(1);
      fireEvent.click(retryButton);
      expect(mockOnCreatePR).toHaveBeenNthCalledWith(2, expect.objectContaining({ targetBranch: 'release/next' }));
      expect(await screen.findByText('https://github.com/test/pr/1')).toBeInTheDocument();
    });

    it('keeps the refusal visible when verification cannot confirm the branch', async () => {
      mockOnCreatePR.mockResolvedValueOnce({
        success: false, errorCode: 'VERIFICATION_UNAVAILABLE', verification: { reason: 'base_unavailable' },
      });
      api.refreshWorktreeVerification = vi.fn().mockResolvedValue({ success: true, data: { state: 'fallback' } });
      renderDialog();
      create();
      fireEvent.click(await screen.findByRole('button', { name: 'Refresh verification' }));
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/could not verify a clean snapshot/i));
      expect(screen.getByRole('alert')).toHaveTextContent(/nothing was pushed/i);
      expect(screen.getByRole('button', { name: 'Retry Create PR' })).toBeDisabled();
      expect(mockOnCreatePR).toHaveBeenCalledTimes(1);
    });

    it.each([
      { success: true, prUrl: 'https://example.com/pull/1' },
      { success: true, prUrl: 'https://example.com/pull/1', alreadyExists: true },
      { success: false, error: 'Could not publish' },
    ])('shows the human approval notice for %j', async (result) => {
      mockOnCreatePR.mockResolvedValueOnce({ ...result, automatedChecksConfigured: false });
      renderDialog();
      create();
      expect(await screen.findByText(/automated checks are not configured.*human approval only/i)).toBeInTheDocument();
    });

    it.each([false, true])(
      'shows the human approval notice in the success view (alreadyExists: %s)',
      async (alreadyExists) => {
        mockOnCreatePR.mockResolvedValueOnce({
          success: true, prUrl: 'https://example.com/pull/7', alreadyExists, automatedChecksConfigured: false,
        });
        renderDialog();
        create();
        // The success view (PR link) and the notice render together.
        expect(await screen.findByText('https://example.com/pull/7')).toBeInTheDocument();
        if (alreadyExists) expect(screen.getByText(/already exists/i)).toBeInTheDocument();
        expect(screen.getByText(/automated checks are not configured.*human approval only/i)).toBeInTheDocument();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      },
    );

    it('does not show the human approval notice when automated checks are configured', async () => {
      mockOnCreatePR.mockResolvedValueOnce({
        success: true, prUrl: 'https://example.com/pull/8', automatedChecksConfigured: true,
      });
      renderDialog();
      create();
      expect(await screen.findByText('https://example.com/pull/8')).toBeInTheDocument();
      expect(screen.queryByText(/automated checks are not configured/i)).not.toBeInTheDocument();
    });
  });

  // zeenha fork: AI-suggested conventional PR title
  describe('suggested title', () => {
    const api = window.electronAPI as unknown as Record<string, unknown>;

    afterEach(() => {
      delete api.suggestWorktreePRTitle;
    });

    it('replaces the task title with the suggestion and asks for the task and base branch', async () => {
      const suggest = vi.fn().mockResolvedValue({ success: true, data: 'feat(auth): add login and registration' });
      api.suggestWorktreePRTitle = suggest;

      render(
        <CreatePRDialog open={true} task={mockTask} worktreeStatus={mockWorktreeStatus}
          onOpenChange={mockOnOpenChange} onCreatePR={mockOnCreatePR} />
      );

      await waitFor(() => {
        expect(screen.getByLabelText(/pr title/i)).toHaveValue('feat(auth): add login and registration');
      });
      expect(suggest).toHaveBeenCalledWith('task-123', 'develop');
    });

    it('never overwrites a title the person has started typing', async () => {
      let resolve!: (v: unknown) => void;
      api.suggestWorktreePRTitle = vi.fn(() => new Promise((r) => { resolve = r; }));

      render(
        <CreatePRDialog open={true} task={mockTask} worktreeStatus={mockWorktreeStatus}
          onOpenChange={mockOnOpenChange} onCreatePR={mockOnCreatePR} />
      );

      const input = await screen.findByLabelText(/pr title/i);
      fireEvent.change(input, { target: { value: 'My own title' } });
      resolve({ success: true, data: 'feat(auth): add login and registration' });

      await waitFor(() => expect(screen.queryByText(/suggesting a short title/i)).not.toBeInTheDocument());
      expect(input).toHaveValue('My own title');
    });

    it('keeps the task title when no suggestion is available', async () => {
      api.suggestWorktreePRTitle = vi.fn().mockResolvedValue({ success: true, data: null });

      render(
        <CreatePRDialog open={true} task={mockTask} worktreeStatus={mockWorktreeStatus}
          onOpenChange={mockOnOpenChange} onCreatePR={mockOnCreatePR} />
      );

      await waitFor(() => expect(screen.queryByText(/suggesting a short title/i)).not.toBeInTheDocument());
      expect(screen.getByLabelText(/pr title/i)).toHaveValue('Implement user authentication');
    });

    // Task 248 (2026-11-08): an Ideation task title is the spec's whole first
    // line; sent as-is it failed "PR title exceeds maximum length of 256".
    it('caps a spec-length task title when no suggestion is available, and submits the capped one', async () => {
      api.suggestWorktreePRTitle = vi.fn().mockResolvedValue({ success: true, data: null });
      const longTask = {
        ...mockTask,
        title: `Give support-chat guest tokens a lifetime: ${'a guest token keeps reading the transcript long after the chat ended, '.repeat(4)}`,
      };
      expect(longTask.title.length).toBeGreaterThan(256);

      render(
        <CreatePRDialog open={true} task={longTask} worktreeStatus={mockWorktreeStatus}
          onOpenChange={mockOnOpenChange} onCreatePR={mockOnCreatePR} />
      );

      await waitFor(() => expect(screen.queryByText(/suggesting a short title/i)).not.toBeInTheDocument());
      expect(screen.getByLabelText(/pr title/i)).toHaveValue('Give support-chat guest tokens a lifetime');

      fireEvent.click(screen.getByRole('button', { name: /create pull request/i }));
      await waitFor(() => expect(mockOnCreatePR).toHaveBeenCalled());
      expect(mockOnCreatePR.mock.calls[0][0].title).toBe('Give support-chat guest tokens a lifetime');
    });
  });
});

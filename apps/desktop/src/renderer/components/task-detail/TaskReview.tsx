import type { Task, WorktreeStatus, WorktreeDiff, MergeConflict, MergeStats, GitConflictInfo } from '../../../shared/types';
import type { ReviewActions } from './hooks/useReviewActions';
import type { WorkspaceCheckState } from './hooks/useTaskDetail';
import {
  StagedSuccessMessage,
  WorkspaceStatus,
  QAFeedbackSection,
  DiscardDialog,
  DiffViewDialog,
  ConflictDetailsDialog,
  LoadingMessage,
  NoWorkspaceMessage,
  StagedInProjectMessage,
  WorkspaceCheckErrorMessage,
  CreatePRDialog
} from './task-review';

type WorkspaceCheck = { state: WorkspaceCheckState; error: string | null };

interface TaskReviewProps {
  task: Task;
  actions: ReviewActions;
  worktreeStatus: WorktreeStatus | null;
  worktreeDiff: WorktreeDiff | null;
  worktreeStatusCheck: WorkspaceCheck;
  worktreeDiffCheck: WorkspaceCheck;
  isLoadingWorktree: boolean;
  showDiscardDialog: boolean;
  showDiffDialog: boolean;
  workspaceError: string | null;
  mergePreview: { files: string[]; conflicts: MergeConflict[]; summary: MergeStats; gitConflicts?: GitConflictInfo; uncommittedChanges?: { hasChanges: boolean; files: string[]; count: number } | null } | null;
  isLoadingPreview: boolean;
  showConflictDialog: boolean;
  onShowDiscardDialog: (show: boolean) => void;
  onShowDiffDialog: (show: boolean) => void;
  onShowConflictDialog: (show: boolean) => void;
  onLoadMergePreview: () => void;
  onRetryWorktreeStatus: () => void;
  onRetryWorktreeDiff: () => void;
  onClose?: () => void;
  onSwitchToTerminals?: () => void;
  onOpenInbuiltTerminal?: (id: string, cwd: string) => void;
  onReviewAgain?: () => void;
  // PR creation
  showPRDialog: boolean;
  onShowPRDialog: (show: boolean) => void;
}

/**
 * TaskReview Component
 *
 * Main component for reviewing task completion, displaying workspace status,
 * merge previews, and providing options to merge, stage, or discard changes.
 *
 * This component has been refactored into smaller, focused sub-components for better
 * maintainability. See ./task-review/ directory for individual component implementations.
 */
export function TaskReview({
  task,
  actions,
  worktreeStatus,
  worktreeDiff,
  worktreeStatusCheck,
  worktreeDiffCheck,
  isLoadingWorktree,
  showDiscardDialog,
  showDiffDialog,
  workspaceError,
  mergePreview,
  isLoadingPreview,
  showConflictDialog,
  onShowDiscardDialog,
  onShowDiffDialog,
  onShowConflictDialog,
  onLoadMergePreview,
  onRetryWorktreeStatus,
  onRetryWorktreeDiff,
  onClose,
  onSwitchToTerminals,
  onOpenInbuiltTerminal,
  onReviewAgain,
  showPRDialog,
  onShowPRDialog
}: TaskReviewProps) {
  const statusVerified = worktreeStatusCheck.state === 'success';
  const hasWorktree = statusVerified && worktreeStatus?.exists === true;
  const statusError = worktreeStatusCheck.state === 'error' ? (
    <WorkspaceCheckErrorMessage
      error={worktreeStatusCheck.error}
      isRetrying={false}
      onRetry={onRetryWorktreeStatus}
    />
  ) : null;

  return (
    <div className="space-y-4">
      {/* Section divider */}
      <div className="section-divider-gradient" />

      {/* zeenha fork: a failed status check is not proof of absence; only verified status enables workspace actions. */}
      {isLoadingWorktree ? (
        <LoadingMessage />
      ) : actions.stagedSuccess ? (
        <>
          {statusError}
          <StagedSuccessMessage
            stagedSuccess={actions.stagedSuccess}
            suggestedCommitMessage={actions.suggestedCommitMessage}
            task={task}
            hasWorktree={hasWorktree}
            isWorktreeVerified={statusVerified}
            projectPath={actions.stagedProjectPath}
            onClose={onClose}
            onReviewAgain={onReviewAgain}
          />
        </>
      ) : task.stagedInMainProject ? (
        <>
          {statusError}
          <StagedInProjectMessage
            task={task}
            projectPath={actions.stagedProjectPath}
            hasWorktree={hasWorktree}
            isWorktreeVerified={statusVerified}
            onClose={onClose}
            onReviewAgain={onReviewAgain}
          />
        </>
      ) : statusError ? (
        statusError
      ) : hasWorktree ? (
        <WorkspaceStatus
          taskId={task.id}
          worktreeStatus={worktreeStatus}
          diffCheckState={worktreeDiffCheck.state}
          diffError={worktreeDiffCheck.error}
          onRetryDiff={onRetryWorktreeDiff}
          workspaceError={actions.error ?? workspaceError}
          stageOnly={actions.stageOnly}
          mergePreview={mergePreview}
          isLoadingPreview={isLoadingPreview}
          isMerging={actions.isMerging}
          isDiscarding={actions.isDiscarding}
          isCreatingPR={actions.isCreatingPR}
          onShowDiffDialog={onShowDiffDialog}
          onShowDiscardDialog={onShowDiscardDialog}
          onShowConflictDialog={onShowConflictDialog}
          onLoadMergePreview={onLoadMergePreview}
          onStageOnlyChange={actions.setStageOnly}
          onMerge={actions.merge}
          onShowPRDialog={onShowPRDialog}
          onClose={onClose}
          onSwitchToTerminals={onSwitchToTerminals}
          onOpenInbuiltTerminal={onOpenInbuiltTerminal}
        />
      ) : statusVerified && worktreeStatus?.exists === false ? (
        <NoWorkspaceMessage task={task} onClose={onClose} />
      ) : (
        <LoadingMessage />
      )}

      {/* QA Feedback Section */}
      <QAFeedbackSection
        feedback={actions.feedback.text}
        isSubmitting={actions.feedback.isSubmitting}
        onFeedbackChange={actions.feedback.setText}
        onReject={actions.feedback.submit}
        images={actions.feedback.images}
        onImagesChange={actions.feedback.setImages}
        submitError={actions.feedback.error}
      />

      {/* Discard Confirmation Dialog */}
      <DiscardDialog
        open={showDiscardDialog}
        task={task}
        worktreeStatus={worktreeStatus}
        isDiscarding={actions.isDiscarding}
        onOpenChange={onShowDiscardDialog}
        onDiscard={actions.discard}
        error={actions.discardError}
      />

      {/* Diff View Dialog */}
      <DiffViewDialog
        open={showDiffDialog && worktreeDiffCheck.state === 'success'}
        worktreeDiff={worktreeDiff}
        onOpenChange={onShowDiffDialog}
      />

      {/* Conflict Details Dialog */}
      <ConflictDetailsDialog
        open={showConflictDialog}
        mergePreview={mergePreview}
        stageOnly={actions.stageOnly}
        onOpenChange={onShowConflictDialog}
        onMerge={actions.merge}
      />

      {/* Create PR Dialog */}
      <CreatePRDialog
        open={showPRDialog}
        task={task}
        worktreeStatus={worktreeStatus}
        onOpenChange={onShowPRDialog}
        onCreatePR={actions.createPR}
      />
    </div>
  );
}

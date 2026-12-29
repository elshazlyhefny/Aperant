import { useState, useEffect, useRef } from 'react';
import { GitPullRequest, Loader2, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog';
import { Button } from '../../ui/button';
import { Input } from '../../ui/input';
import { Label } from '../../ui/label';
import { Checkbox } from '../../ui/checkbox';
import type { Task, WorktreeStatus, WorktreeCreatePRResult, WorktreeRefreshVerificationResult } from '../../../../shared/types';
import { capPRTitle } from '../../../../shared/utils/pr-title';

function isVerificationRefusal(result: WorktreeCreatePRResult | null): boolean {
  return !result?.success && (
    result?.errorCode === 'VERIFICATION_MISMATCH' || result?.errorCode === 'VERIFICATION_UNAVAILABLE'
  );
}

interface CreatePRDialogProps {
  open: boolean;
  task: Task;
  worktreeStatus: WorktreeStatus | null;
  onOpenChange: (open: boolean) => void;
  onCreatePR: (options: { targetBranch?: string; title?: string; draft?: boolean }) => Promise<WorktreeCreatePRResult | null>;
}

/**
 * Dialog for creating a Pull Request from a worktree branch
 * Allows user to specify target branch, PR title, and draft status
 */
export function CreatePRDialog({
  open,
  task,
  worktreeStatus,
  onOpenChange,
  onCreatePR
}: CreatePRDialogProps) {
  const { t } = useTranslation(['taskReview', 'common']);
  const [targetBranch, setTargetBranch] = useState('');
  const [prTitle, setPrTitle] = useState('');
  const [isDraft, setIsDraft] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [result, setResult] = useState<WorktreeCreatePRResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshState, setRefreshState] = useState<WorktreeRefreshVerificationResult['state'] | null>(null);
  const dialogSession = useRef(0);
  const isBusy = isCreating || isRefreshing;
  const verificationRefused = isVerificationRefusal(result);
  const verificationReason = result?.verification?.reason;
  const verifiedFresh = refreshState === 'verified_fresh';
  const checksNotice = result?.automatedChecksConfigured === false && (
    <p className="mt-2 text-sm text-muted-foreground">{t('taskReview:pr.verification.notConfigured')}</p>
  );
  // zeenha fork: an AI-suggested conventional title replaces the task title
  // when it arrives, unless the person has already started editing.
  const [suggestingTitle, setSuggestingTitle] = useState(false);
  const titleEditedRef = useRef(false);

  // Reset state when dialog opens
  useEffect(() => {
    if (open) {
      setTargetBranch(worktreeStatus?.baseBranch || '');
      // zeenha fork: capped (first sentence / lead clause, ≤ 100) until the
      // model's suggestion arrives; the raw task title can exceed GitHub's limit.
      setPrTitle(capPRTitle(task.title));
      setIsDraft(false);
      setResult(null);
      setError(null);
      setRefreshState(null);
    }
    // A refresh can finish after the user closes the dialog or switches tasks.
    return () => { dialogSession.current += 1; };
  }, [open, worktreeStatus?.baseBranch, task.id, task.title]);

  useEffect(() => {
    if (!open) return;
    titleEditedRef.current = false;
    const suggest = window.electronAPI?.suggestWorktreePRTitle;
    if (!suggest) return;

    let cancelled = false;
    setSuggestingTitle(true);
    suggest(task.id, worktreeStatus?.baseBranch || undefined)
      .then((res) => {
        if (!cancelled && res?.success && res.data && !titleEditedRef.current) {
          setPrTitle(res.data);
        }
      })
      .catch(() => { /* keep the task title */ })
      .finally(() => {
        if (!cancelled) setSuggestingTitle(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, task.id, worktreeStatus?.baseBranch]);

  // Frontend validation functions
  const validateBranchName = (branch: string): string | null => {
    if (!branch.trim()) return null; // Empty is OK, will use default
    // Basic git branch name rules: no spaces, .., @{, \, etc.
    if (!/^[a-zA-Z0-9/_-]+$/.test(branch)) {
      return t('taskReview:pr.errors.invalidBranchName');
    }
    return null;
  };

  const validatePRTitle = (title: string): string | null => {
    if (!title.trim()) {
      return t('taskReview:pr.errors.emptyTitle');
    }
    return null;
  };

  const handleCreatePR = async () => {
    if (isBusy || (verificationRefused && !verifiedFresh)) return;

    // Frontend validation before submitting
    const branchError = validateBranchName(targetBranch);
    if (branchError) {
      setError(branchError);
      return;
    }

    const titleError = validatePRTitle(prTitle);
    if (titleError) {
      setError(titleError);
      return;
    }

    const session = dialogSession.current;
    setIsCreating(true);
    setError(null);
    if (!verificationRefused) setResult(null);

    try {
      const prResult = await onCreatePR({
        targetBranch: targetBranch || undefined,
        title: prTitle || undefined,
        draft: isDraft
      });

      if (session !== dialogSession.current) return;
      setResult(prResult);
      setRefreshState(null);
      if (!prResult) {
        setError(t('taskReview:pr.errors.unknown'));
      } else if (!prResult.success && !isVerificationRefusal(prResult)) {
        // zeenha fork: the latest base conflicts with the task branch.
        setError(
          prResult.errorCode === 'BASE_CONFLICT'
            ? t('taskReview:bulkPR.errors.baseConflict', { files: (prResult.conflictFiles ?? []).join(', ') })
            : prResult.errorCode === 'TASK_INCOMPLETE'
              ? t('taskReview:bulkPR.errors.taskIncomplete')
              : prResult.error || t('taskReview:pr.errors.unknown')
        );
      }
    } catch (err) {
      if (session === dialogSession.current) {
        setResult(null);
        setRefreshState(null);
        setError(err instanceof Error ? err.message : t('taskReview:pr.errors.unknown'));
      }
    } finally {
      setIsCreating(false);
    }
  };

  // zeenha fork: refreshing only updates the evidence; publishing requires another click.
  const handleRefreshVerification = async () => {
    if (isBusy) return;

    const session = dialogSession.current;
    setIsRefreshing(true);
    setRefreshState(null);
    setError(null);
    try {
      const response = await window.electronAPI.refreshWorktreeVerification(task.id, {
        targetBranch: targetBranch || undefined,
      });
      if (session === dialogSession.current) {
        setRefreshState(response.success ? response.data?.state ?? 'error' : 'error');
      }
    } catch {
      if (session === dialogSession.current) setRefreshState('error');
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleClose = () => {
    onOpenChange(false);
  };

  const handleOpenPR = () => {
    if (result?.prUrl && window.electronAPI?.openExternal) {
      window.electronAPI.openExternal(result.prUrl);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GitPullRequest className="h-5 w-5 text-primary" />
            {t('taskReview:pr.title')}
          </DialogTitle>
          <DialogDescription>
            {t('taskReview:pr.description', { taskTitle: task.title })}
          </DialogDescription>
        </DialogHeader>

        {/* Success State */}
        {result?.success && (
          <div className="space-y-4">
            <div className="bg-success/10 border border-success/30 rounded-lg p-4">
              <p className="text-sm text-success font-medium mb-2">
                {result.alreadyExists
                  ? t('taskReview:pr.success.alreadyExists')
                  : t('taskReview:pr.success.created')}
              </p>
              {result.prUrl && (
                <button
                  type="button"
                  data-testid="pr-link-button"
                  onClick={handleOpenPR}
                  className="text-sm text-primary hover:underline flex items-center gap-1 bg-transparent border-none cursor-pointer p-0"
                >
                  {result.prUrl}
                  <ExternalLink className="h-3 w-3" />
                </button>
              )}
              {checksNotice}
            </div>
            <DialogFooter>
              <Button onClick={handleClose}>
                {t('common:buttons.close')}
              </Button>
            </DialogFooter>
          </div>
        )}

        {/* Verification refusal and explicit retry */}
        {verificationRefused && (
          <div className="space-y-4">
            {!verifiedFresh && (
              <div role="alert" className="space-y-2 bg-destructive/10 border border-destructive/30 rounded-lg p-4 text-sm">
                <h3 className="font-medium text-destructive">{t('taskReview:pr.verification.title')}</h3>
                <p>{t('taskReview:pr.verification.nothingPushed')}</p>
                {verificationReason && <p>{t(`taskReview:pr.verification.reasons.${verificationReason}`)}</p>}
                <p>{t('taskReview:pr.verification.howToFix')}</p>
              </div>
            )}
            {checksNotice}
            {error && <p className="text-sm text-destructive">{error}</p>}
            <div role="status" className="text-sm empty:hidden">
              {isRefreshing
                ? t('taskReview:pr.verification.refreshing')
                : refreshState && t(`taskReview:pr.verification.refreshResult.${refreshState}`)}
            </div>
            <DialogFooter className="flex-wrap">
              <Button variant="outline" onClick={handleClose}>
                {t('common:buttons.cancel')}
              </Button>
              <Button variant="outline" onClick={handleRefreshVerification} disabled={isBusy}>
                {t('taskReview:pr.verification.refresh')}
              </Button>
              <Button onClick={handleCreatePR} disabled={isBusy || !verifiedFresh}>
                {isCreating ? t('taskReview:pr.actions.creating') : t('taskReview:pr.verification.retry')}
              </Button>
            </DialogFooter>
          </div>
        )}

        {/* Error State */}
        {error && !result?.success && !verificationRefused && (
          <div className="space-y-4">
            <div className="bg-destructive/10 border border-destructive/30 rounded-lg p-4">
              <p className="text-sm text-destructive">{error}</p>
              {checksNotice}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={handleClose}>
                {t('common:buttons.cancel')}
              </Button>
              <Button onClick={handleCreatePR} disabled={isBusy}>
                {t('taskReview:pr.actions.retry')}
              </Button>
            </DialogFooter>
          </div>
        )}

        {/* Form State */}
        {!result?.success && !error && !verificationRefused && (
          <div className="space-y-4">
            {/* Branch Info */}
            <div className="bg-muted/50 rounded-lg p-3 text-sm" data-testid="pr-stats-container">
              <div className="flex justify-between mb-1">
                <span className="text-muted-foreground">{t('taskReview:pr.labels.sourceBranch')}:</span>
                <span className="font-mono">{worktreeStatus?.branch || t('taskReview:pr.labels.unknown')}</span>
              </div>
              {worktreeStatus?.exists && (
                <>
                  <div className="flex justify-between mb-1">
                    <span className="text-muted-foreground">{t('taskReview:pr.labels.commits')}:</span>
                    <span>{worktreeStatus.commitCount || 0}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">{t('taskReview:pr.labels.changes')}:</span>
                    <span>
                      <span className="text-success">+{worktreeStatus.additions || 0}</span>
                      {' / '}
                      <span className="text-destructive">-{worktreeStatus.deletions || 0}</span>
                    </span>
                  </div>
                </>
              )}
            </div>

            {/* Target Branch */}
            <div className="space-y-2">
              <Label htmlFor="targetBranch">{t('taskReview:pr.labels.targetBranch')}</Label>
              <Input
                id="targetBranch"
                value={targetBranch}
                onChange={(e) => setTargetBranch(e.target.value)}
                placeholder={worktreeStatus?.baseBranch || 'main'}
                disabled={isBusy}
              />
              <p className="text-xs text-muted-foreground">
                {t('taskReview:pr.hints.targetBranch')}
              </p>
            </div>

            {/* PR Title (optional) */}
            <div className="space-y-2">
              <Label htmlFor="prTitle">{t('taskReview:pr.labels.prTitle')}</Label>
              <Input
                id="prTitle"
                value={prTitle}
                onChange={(e) => {
                  titleEditedRef.current = true;
                  setPrTitle(e.target.value);
                }}
                placeholder={capPRTitle(task.title)}
              />
              <p className="text-xs text-muted-foreground">
                {suggestingTitle ? (
                  <span className="inline-flex items-center gap-1" role="status">
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    {t('taskReview:pr.hints.suggestingTitle')}
                  </span>
                ) : (
                  t('taskReview:pr.hints.prTitle')
                )}
              </p>
            </div>

            {/* Draft PR Checkbox */}
            <div className="flex items-center gap-2">
              <Checkbox
                id="draft-pr-checkbox"
                checked={isDraft}
                onCheckedChange={(checked) => setIsDraft(checked === true)}
              />
              <label htmlFor="draft-pr-checkbox" className="text-sm cursor-pointer">
                {t('taskReview:pr.labels.draftPR')}
              </label>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={handleClose} disabled={isCreating}>
                {t('common:buttons.cancel')}
              </Button>
              <Button onClick={handleCreatePR} disabled={isBusy}>
                {isCreating ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {t('taskReview:pr.actions.creating')}
                  </>
                ) : (
                  <>
                    <GitPullRequest className="mr-2 h-4 w-4" />
                    {t('taskReview:pr.actions.create')}
                  </>
                )}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

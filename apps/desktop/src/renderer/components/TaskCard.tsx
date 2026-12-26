import { debugLog } from '@shared/utils/debug-logger';
import { useState, useEffect, useRef, memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Play, Square, Clock, Zap, Target, Shield, Gauge, Palette, FileCode, Bug, Wrench, Loader2, AlertTriangle, RotateCcw, Archive, GitPullRequest, MoreVertical, ListRestart } from 'lucide-react';
import { Card, CardContent } from './ui/card';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import { cn, formatRelativeTime, sanitizeMarkdownForDisplay } from '../lib/utils';
import { getStoppedPhase } from '@shared/utils/review-group';
import { PhaseProgressIndicator } from './PhaseProgressIndicator';
import { QueueWaitBadge } from './QueueWaitBadge';
import { useTaskQueueStore } from '../stores/task-queue-store';
import { selectExecutionAction, type ExecutionAction } from './task-detail/execution-action';
import {
  TASK_CATEGORY_LABELS,
  TASK_CATEGORY_COLORS,
  TASK_COMPLEXITY_COLORS,
  TASK_COMPLEXITY_LABELS,
  TASK_IMPACT_COLORS,
  TASK_IMPACT_LABELS,
  TASK_PRIORITY_COLORS,
  TASK_PRIORITY_LABELS,
  EXECUTION_PHASE_LABEL_KEYS,
  EXECUTION_PHASE_BADGE_COLORS,
  TASK_STATUS_COLUMNS,
  TASK_STATUS_LABELS,
  JSON_ERROR_PREFIX,
  JSON_ERROR_TITLE_SUFFIX
} from '../../shared/constants';
import { useTaskStore, stopTask, checkTaskRunning, recoverStuckTask, isIncompleteHumanReview, archiveTasks, hasRecentActivity, startTaskOrQueue, retryFailedTask, replanFailedTask } from '../stores/task-store';
import { useToast } from '../hooks/use-toast';
import { useDaemonStop } from '../hooks/useDaemonStop';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip';
import { evaluateTaskDependencies, type DependencyEvaluation } from '../../shared/utils/task-dependencies';
import type { Task, TaskCategory, ReviewReason, TaskStatus } from '../../shared/types';
import type { TaskFileOverlap } from '../../shared/utils/file-overlap';

// Category icon mapping
const CategoryIcon: Record<TaskCategory, typeof Zap> = {
  feature: Target,
  bug_fix: Bug,
  refactoring: Wrench,
  documentation: FileCode,
  security: Shield,
  performance: Gauge,
  ui_ux: Palette,
  infrastructure: Wrench,
  testing: FileCode
};

// Catastrophic stuck detection interval (ms).
// XState handles all normal process-exit transitions via PROCESS_EXITED events.
// This is a last-resort safety net: if XState somehow fails to transition the task
// out of in_progress after the process dies, flag it as stuck after 60 seconds.
const STUCK_CHECK_INTERVAL_MS = 60_000;

interface TaskCardProps {
  task: Task;
  onClick: () => void;
  // zeenha fork: open a dependency from the queue wait details.
  onOpenTask?: (task: Task) => void;
  onStatusChange?: (newStatus: TaskStatus) => unknown;
  // Optional selectable mode props for multi-selection
  isSelectable?: boolean;
  isSelected?: boolean;
  onToggleSelect?: () => void;
  // zeenha fork: other tasks planning to change the same files, and the title of the task this one waits for
  fileOverlaps?: TaskFileOverlap[];
  holdBlockerTitle?: string;
}

/** Stable signature of an overlap list, so the memo comparator sees content changes. */
function overlapSignature(overlaps?: TaskFileOverlap[]): string {
  return overlaps ? overlaps.map((o) => `${o.taskId}:${o.title}:${o.files.length}`).join('|') : '';
}

// Custom comparator for React.memo - only re-render when relevant task data changes
function taskCardPropsAreEqual(prevProps: TaskCardProps, nextProps: TaskCardProps): boolean {
  const prevTask = prevProps.task;
  const nextTask = nextProps.task;

  // Fast path: same reference (include selectable props)
  if (
    prevTask === nextTask &&
    prevProps.onClick === nextProps.onClick &&
    prevProps.onOpenTask === nextProps.onOpenTask &&
    prevProps.onStatusChange === nextProps.onStatusChange &&
    prevProps.isSelectable === nextProps.isSelectable &&
    prevProps.isSelected === nextProps.isSelected &&
    prevProps.onToggleSelect === nextProps.onToggleSelect &&
    prevProps.fileOverlaps === nextProps.fileOverlaps &&
    prevProps.holdBlockerTitle === nextProps.holdBlockerTitle
  ) {
    return true;
  }

  // Check selectable props first (cheap comparison)
  if (
    prevProps.onOpenTask !== nextProps.onOpenTask ||
    prevProps.isSelectable !== nextProps.isSelectable ||
    prevProps.isSelected !== nextProps.isSelected ||
    prevProps.holdBlockerTitle !== nextProps.holdBlockerTitle ||
    overlapSignature(prevProps.fileOverlaps) !== overlapSignature(nextProps.fileOverlaps)
  ) {
    return false;
  }

  // Compare only the fields that affect rendering
  const isEqual = (
    prevTask.id === nextTask.id &&
    prevTask.projectId === nextTask.projectId &&
    prevTask.status === nextTask.status &&
    prevTask.title === nextTask.title &&
    prevTask.description === nextTask.description &&
    prevTask.updatedAt === nextTask.updatedAt &&
    prevTask.reviewReason === nextTask.reviewReason &&
    prevTask.failureReason === nextTask.failureReason &&
    prevTask.executionProgress?.phase === nextTask.executionProgress?.phase &&
    prevTask.executionProgress?.phaseProgress === nextTask.executionProgress?.phaseProgress &&
    prevTask.subtasks.length === nextTask.subtasks.length &&
    prevTask.metadata?.fastMode === nextTask.metadata?.fastMode &&
    prevTask.metadata?.category === nextTask.metadata?.category &&
    prevTask.metadata?.complexity === nextTask.metadata?.complexity &&
    prevTask.metadata?.archivedAt === nextTask.metadata?.archivedAt &&
    prevTask.metadata?.prUrl === nextTask.metadata?.prUrl &&
    prevTask.metadata?.holdUntilTaskId === nextTask.metadata?.holdUntilTaskId &&
    // Check if any subtask statuses changed (compare all subtasks)
    prevTask.subtasks.every((s, i) => s.status === nextTask.subtasks[i]?.status)
  );

  // Only log when actually re-rendering (reduces noise significantly)
  if (window.DEBUG && !isEqual) {
    const changes: string[] = [];
    if (prevTask.status !== nextTask.status) changes.push(`status: ${prevTask.status} -> ${nextTask.status}`);
    if (prevTask.executionProgress?.phase !== nextTask.executionProgress?.phase) {
      changes.push(`phase: ${prevTask.executionProgress?.phase} -> ${nextTask.executionProgress?.phase}`);
    }
    if (prevTask.subtasks.length !== nextTask.subtasks.length) {
      changes.push(`subtasks: ${prevTask.subtasks.length} -> ${nextTask.subtasks.length}`);
    }
    debugLog(`[TaskCard] Re-render: ${prevTask.id} | ${changes.join(', ') || 'other fields'}`);
  }

  return isEqual;
}

// zeenha fork: daemon stop failure codes -> tasks:daemonStop.errors.* keys
const DAEMON_STOP_ERROR_KEYS: Record<string, string> = {
  'no-daemon': 'noDaemon',
  'not-running-on-daemon': 'notRunning',
  'daemon-released': 'daemonReleased',
  timeout: 'timeout',
};

export const TaskCard = memo(function TaskCard({
  task,
  onClick,
  onOpenTask,
  onStatusChange,
  isSelectable,
  isSelected,
  onToggleSelect,
  fileOverlaps,
  holdBlockerTitle
}: TaskCardProps) {
  const { t } = useTranslation(['tasks', 'errors']);
  const { toast } = useToast();
  const [isStuck, setIsStuck] = useState(false);
  const [isRecovering, setIsRecovering] = useState(false);
  const stuckIntervalRef = useRef<NodeJS.Timeout | null>(null);

  // zeenha fork: fall back to local dependency evaluation only before the owner
  // supplies diagnostics (including an unavailable or stale result).
  const isQueued = task.status === 'queue' && !task.metadata?.archivedAt;
  const hasQueueDiagnostics = useTaskQueueStore((s) => isQueued && !!s.diagnosticsByProject[task.projectId]);
  const hasTaskDeps = isQueued && !hasQueueDiagnostics && (task.metadata?.taskDependencies?.length ?? 0) > 0;
  // Use a primitive selector so unrelated task updates do not re-render the card.
  const heldKey = useTaskStore((s) =>
    hasTaskDeps ? JSON.stringify(evaluateTaskDependencies(task, s.tasks.filter((t) => t.projectId === task.projectId))) : ''
  );
  const held = useMemo<DependencyEvaluation | null>(() => {
    if (!heldKey) return null;
    const parsed = JSON.parse(heldKey) as DependencyEvaluation;
    return parsed.state === 'ready' ? null : parsed;
  }, [heldKey]);

  const isRunning = task.status === 'in_progress';
  // zeenha fork: a daemon-run task has no local agent, so it is stopped over IPC
  const daemonStop = useDaemonStop(task);
  const { isDaemonRun } = daemonStop;
  const daemonStopError = daemonStop.error
    ? t(`tasks:daemonStop.errors.${DAEMON_STOP_ERROR_KEYS[daemonStop.error] ?? 'generic'}`)
    : undefined;
  useEffect(() => {
    if (daemonStopError) toast({ description: daemonStopError, variant: 'destructive' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [daemonStop.error]);
  // zeenha fork: advisory warnings, only for tasks still in play
  const overlapList = task.metadata?.archivedAt || task.status === 'done' ? [] : (fileOverlaps ?? []);
  const hasOverlap = overlapList.length > 0;
  const isWaiting = !!holdBlockerTitle && !task.metadata?.archivedAt && task.status !== 'done';
  // zeenha fork: the run failed before doing any work (Failed column)
  const isFailed = task.status === 'error';
  const executionPhase = task.executionProgress?.phase;
  const hasActiveExecution = executionPhase && executionPhase !== 'idle' && executionPhase !== 'complete' && executionPhase !== 'failed';

  // Check if task is in human_review but has no completed subtasks (crashed/incomplete)
  const isIncomplete = isIncompleteHumanReview(task);

  // zeenha fork: render and dispatch share one decision so daemon ownership wins over
  // stale stuck, incomplete or account_required state. isStuck can remain true for
  // one render after isDaemonRun changes, before the stuck-detection effect clears it.
  const executionAction = selectExecutionAction({
    status: task.status,
    reviewReason: task.reviewReason,
    isDaemonRun,
    isRunning,
    isStuck,
    isIncomplete,
  });

  // Memoize expensive computations to avoid running on every render
  // Truncate description for card display - full description shown in modal
  // Handle JSON error tasks with i18n
  const sanitizedDescription = useMemo(() => {
    if (!task.description) return null;
    // Check for JSON error marker and use i18n
    if (task.description.startsWith(JSON_ERROR_PREFIX)) {
      const errorMessage = task.description.slice(JSON_ERROR_PREFIX.length);
      const translatedDesc = t('errors:task.jsonError.description', { error: errorMessage });
      return sanitizeMarkdownForDisplay(translatedDesc, 120);
    }
    return sanitizeMarkdownForDisplay(task.description, 120);
  }, [task.description, t]);

  // Memoize title with JSON error suffix handling
  const displayTitle = useMemo(() => {
    if (task.title.endsWith(JSON_ERROR_TITLE_SUFFIX)) {
      const baseName = task.title.slice(0, -JSON_ERROR_TITLE_SUFFIX.length);
      return `${baseName} ${t('errors:task.jsonError.titleSuffix')}`;
    }
    return task.title;
  }, [task.title, t]);

  // Memoize relative time (recalculates only when updatedAt changes)
  const relativeTime = useMemo(
    () => formatRelativeTime(task.updatedAt),
    [task.updatedAt]
  );

  // Memoize status menu items to avoid recreating on every render
  const statusMenuItems = useMemo(() => {
    if (!onStatusChange) return null;
    return TASK_STATUS_COLUMNS.filter(status => status !== task.status).map((status) => (
      <DropdownMenuItem
        key={status}
        onClick={() => onStatusChange(status)}
      >
        {t(TASK_STATUS_LABELS[status])}
      </DropdownMenuItem>
    ));
  }, [task.status, onStatusChange, t]);

  // Catastrophic stuck detection — last-resort safety net.
  // XState handles all normal transitions via PROCESS_EXITED events.
  // This only fires if XState somehow fails to transition after 60s with no activity.
  useEffect(() => {
    // zeenha fork: no local agent exists for a daemon run, so never call it stuck
    if (!isRunning || isDaemonRun) {
      setIsStuck(false);
      if (stuckIntervalRef.current) {
        clearInterval(stuckIntervalRef.current);
        stuckIntervalRef.current = null;
      }
      return;
    }

    stuckIntervalRef.current = setInterval(() => {
      // If any activity (status, progress, logs) was recorded recently, task is alive
      if (hasRecentActivity(task.id)) {
        setIsStuck(false);
        return;
      }

      // No activity for 60s — verify process is actually gone
      checkTaskRunning(task.id).then((actuallyRunning) => {
        // Re-check activity in case something arrived while the IPC was in flight
        if (hasRecentActivity(task.id)) {
          setIsStuck(false);
        } else {
          setIsStuck(!actuallyRunning);
        }
      });
    }, STUCK_CHECK_INTERVAL_MS);

    return () => {
      if (stuckIntervalRef.current) {
        clearInterval(stuckIntervalRef.current);
      }
    };
  }, [task.id, isRunning, isDaemonRun]);

  const startLocally = async () => {
    const result = await startTaskOrQueue(task.id);
    if (!result.success) {
      toast({
        title: t('tasks:wizard.errors.startFailed'),
        description: result.error,
        variant: 'destructive',
      });
    } else if (result.action === 'held') {
      toast({ title: t('tasks:overlap.heldToast', { title: task.title }) });
    } else if (result.action === 'queued') {
      toast({ title: t('tasks:queue.movedToQueue') });
    }
  };

  const executeAction = async (action: ExecutionAction, e: React.MouseEvent) => {
    e.stopPropagation();
    switch (action.kind) {
      case 'daemon_stop':
        daemonStop.stop();
        return;
      case 'recover': {
        setIsRecovering(true);
        // Auto-restart the task after recovery (no need to click Start again)
        const result = await recoverStuckTask(task.id, { autoRestart: true });
        if (result.success) {
          setIsStuck(false);
        }
        setIsRecovering(false);
        return;
      }
      case 'resume':
      case 'local_start':
        await startLocally();
        return;
      case 'local_stop':
        stopTask(task.id);
        return;
      case 'none':
        return;
      default: {
        const exhaustive: never = action;
        return exhaustive;
      }
    }
  };

  // zeenha fork: Retry continues a failed task from where it stopped; Re-plan discards its plan first.
  const handleFix = async (kind: 'retry' | 'replan', e?: React.MouseEvent) => {
    e?.stopPropagation();
    const result = kind === 'retry' ? await retryFailedTask(task.id) : await replanFailedTask(task.id);
    if (!result.success) {
      toast({
        title: t('tasks:wizard.errors.startFailed'),
        description: result.error,
        variant: 'destructive',
      });
    } else if (result.action === 'held') {
      toast({ title: t('tasks:overlap.heldToast', { title: task.title }) });
    } else if (result.action === 'queued') {
      toast({ title: t('tasks:queue.movedToQueue') });
    }
  };

  const handleArchive = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const result = await archiveTasks(task.projectId, [task.id]);
    if (!result.success) {
      console.error('[TaskCard] Failed to archive task:', task.id, result.error);
    }
  };

  const handleViewPR = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (task.metadata?.prUrl && window.electronAPI?.openExternal) {
      window.electronAPI.openExternal(task.metadata.prUrl);
    }
  };

  const getStatusBadgeVariant = (status: string) => {
    switch (status) {
      case 'in_progress':
        return 'info';
      case 'ai_review':
        return 'warning';
      case 'human_review':
        return 'purple';
      case 'done':
        return 'success';
      case 'error':
        return 'destructive';
      default:
        return 'secondary';
    }
  };

  const getStatusLabel = (status: string) => {
    switch (status) {
      case 'in_progress':
        return t('labels.running');
      case 'ai_review':
        return t('labels.aiReview');
      case 'human_review':
        return t('labels.needsReview');
      case 'done':
        return t('status.complete');
      case 'error':
        return t('labels.failed');
      default:
        return t('labels.pending');
    }
  };

  const getReviewReasonLabel = (reason?: ReviewReason): { label: string; variant: 'success' | 'destructive' | 'warning' } | null => {
    if (!reason) return null;
    switch (reason) {
      case 'completed':
        return { label: t('reviewReason.completed'), variant: 'success' };
      case 'errors':
        return { label: t('reviewReason.hasErrors'), variant: 'destructive' };
      case 'qa_rejected':
        return { label: t('reviewReason.qaIssues'), variant: 'warning' };
      case 'plan_review':
        return { label: t('reviewReason.approvePlan'), variant: 'warning' };
      case 'stopped':
        return { label: t('reviewReason.stopped'), variant: 'warning' };
      case 'account_required':
        return { label: t('reviewReason.accountRequired'), variant: 'warning' };
      case 'token_budget':
        return { label: t('reviewReason.tokenBudget'), variant: 'warning' };
      default:
        return null;
    }
  };

  // zeenha fork: prefer the recorded review reason. Every human_review task is persisted with
  // executionPhase 'complete', so the phase alone cannot tell a finished task from a
  // stopped, rejected or account_required one; it only fills in a missing reason.
  const effectiveReviewReason: ReviewReason | undefined =
    task.reviewReason ?? (executionPhase === 'complete' ? 'completed' : undefined);
  const reviewReasonInfo = task.status === 'human_review' ? getReviewReasonLabel(effectiveReviewReason) : null;

  const isArchived = !!task.metadata?.archivedAt;

  return (
    <Card
      className={cn(
        'card-surface task-card-enhanced cursor-pointer',
        isRunning && !isStuck && 'ring-2 ring-primary border-primary task-running-pulse',
        isStuck && 'ring-2 ring-warning border-warning task-stuck-pulse',
        isArchived && 'opacity-60 hover:opacity-80',
        isSelectable && isSelected && 'ring-2 ring-ring border-ring bg-accent/10'
      )}
      onClick={onClick}
    >
      <CardContent className="p-4">
        <div className={isSelectable ? 'flex gap-3' : undefined}>
          {/* Checkbox for selectable mode - stops event propagation */}
          {isSelectable && (
            <div className="flex-shrink-0 pt-0.5">
              <Checkbox
                checked={isSelected}
                onCheckedChange={onToggleSelect}
                onClick={(e) => e.stopPropagation()}
                aria-label={t('tasks:actions.selectTask', { title: displayTitle })}
              />
            </div>
          )}

          <div className={isSelectable ? 'flex-1 min-w-0' : undefined}>
            {/* Title - full width, no wrapper */}
            <h3
              className="font-semibold text-sm text-foreground line-clamp-2 leading-snug"
              title={displayTitle}
            >
              {displayTitle}
            </h3>

        {/* Description - sanitized to handle markdown content (memoized) */}
        {sanitizedDescription && (
          <p className="mt-2 text-xs text-muted-foreground line-clamp-2">
            {sanitizedDescription}
          </p>
        )}

        {/* zeenha fork: why a failed task failed */}
        {isFailed && (
          <p
            className="mt-2 text-xs text-destructive line-clamp-2"
            title={task.failureReason || t('failedTask.noReason')}
            data-testid="task-card-failure-reason"
          >
            {task.failureReason || t('failedTask.noReason')}
          </p>
        )}

        {/* zeenha fork: nothing is wrong with the work; the account needs the user, then Resume continues it */}
        {task.status === 'human_review' && task.reviewReason === 'account_required' && (
          <p
            className="mt-2 text-xs text-warning"
            title={task.failureReason}
            data-testid="task-card-account-required"
          >
            {t('reviewReason.accountRequiredHint')}
          </p>
        )}

        {/* Metadata badges */}
        {(task.metadata || hasQueueDiagnostics || held || isStuck || isIncomplete || hasActiveExecution || reviewReasonInfo || isFailed || hasOverlap || isWaiting) && (
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {/* Stuck indicator - highest priority */}
            {isStuck && (
              <Badge
                variant="outline"
                className="text-[10px] px-1.5 py-0.5 flex items-center gap-1 bg-warning/10 text-warning border-warning/30 badge-priority-urgent"
              >
                <AlertTriangle className="h-2.5 w-2.5" />
                {t('labels.stuck')}
              </Badge>
            )}
            {/* Incomplete indicator - task in human_review but no subtasks completed */}
            {isIncomplete && !isStuck && (
              <Badge
                variant="outline"
                className="text-[10px] px-1.5 py-0.5 flex items-center gap-1 bg-orange-500/10 text-orange-400 border-orange-500/30"
              >
                <AlertTriangle className="h-2.5 w-2.5" />
                {t('labels.incomplete')}
              </Badge>
            )}
            {/* zeenha fork: waiting on a task this one overlaps with */}
            {isWaiting && (
              <Badge
                variant="outline"
                data-testid="task-card-waiting-badge"
                className="text-[10px] px-1.5 py-0.5 flex items-center gap-1 bg-warning/10 text-warning border-warning/30"
              >
                <Clock className="h-2.5 w-2.5" />
                {t('overlap.waitingFor', { title: holdBlockerTitle })}
              </Badge>
            )}
            {/* zeenha fork: other tasks plan to change the same files */}
            {hasOverlap && (
              <Badge
                variant="outline"
                data-testid="task-card-overlap-badge"
                title={overlapList
                  .map((o) => t('overlap.tooltip', { title: o.title, count: o.files.length }))
                  .join('\n')}
                className="text-[10px] px-1.5 py-0.5 flex items-center gap-1 bg-warning/10 text-warning border-warning/30"
              >
                <AlertTriangle className="h-2.5 w-2.5" />
                {overlapList.length > 1
                  ? t('overlap.badgeMore', { title: overlapList[0].title, count: overlapList.length - 1 })
                  : t('overlap.badge', { title: overlapList[0].title })}
              </Badge>
            )}
            {hasQueueDiagnostics && <QueueWaitBadge task={task} onOpenTask={onOpenTask} />}
            {/* zeenha fork: client-side dependency fallback before owner diagnostics */}
            {held && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Badge
                    variant="outline"
                    data-testid="task-card-dependency-hold"
                    data-state={held.state}
                    className={cn(
                      'text-[10px] px-1.5 py-0.5 flex items-center gap-1',
                      held.state === 'blocked'
                        ? 'bg-warning/10 text-warning border-warning/30'
                        : 'bg-muted text-muted-foreground border-border'
                    )}
                  >
                    {held.state === 'blocked' ? <AlertTriangle className="h-2.5 w-2.5" /> : <Clock className="h-2.5 w-2.5" />}
                    {held.state === 'blocked'
                      ? held.blockers[0].reason === 'failed'
                        ? t('tasks:dependencies.heldFailed', { title: held.blockers[0].title })
                        : t('tasks:dependencies.heldMissing', { title: held.blockers[0].title })
                      : t('tasks:dependencies.waitingFor', { title: held.blockers[0].title })}
                    {held.blockers.length > 1 && (
                      <span>{t('tasks:dependencies.waitingForMore', { count: held.blockers.length - 1 })}</span>
                    )}
                  </Badge>
                </TooltipTrigger>
                <TooltipContent>
                  <ul className="space-y-0.5 text-xs">
                    {held.blockers.map((b) => (
                      <li key={b.taskId}>
                        {b.title}: {t(`tasks:dependencies.reason.${b.reason}`)}
                      </li>
                    ))}
                  </ul>
                  {held.state === 'blocked' && <p className="mt-1 text-xs">{t('tasks:dependencies.heldHint')}</p>}
                </TooltipContent>
              </Tooltip>
            )}
            {/* Archived indicator - task has been released */}
            {task.metadata?.archivedAt && (
              <Badge
                variant="outline"
                className="text-[10px] px-1.5 py-0.5 flex items-center gap-1 bg-muted text-muted-foreground border-border"
              >
                <Archive className="h-2.5 w-2.5" />
                {t('status.archived')}
              </Badge>
            )}
            {/* Execution phase badge - shown when actively running */}
            {hasActiveExecution && executionPhase && !isStuck && !isIncomplete && (
              <Badge
                variant="outline"
                className={cn(
                  'text-[10px] px-1.5 py-0.5 flex items-center gap-1',
                  EXECUTION_PHASE_BADGE_COLORS[executionPhase]
                )}
              >
                <Loader2 className="h-2.5 w-2.5 animate-spin" />
                {t(EXECUTION_PHASE_LABEL_KEYS[executionPhase])}
              </Badge>
            )}
             {/* Status badge - hide when execution phase badge is showing */}
             {!hasActiveExecution && (
               task.status === 'done' ? (
                    <Badge
                      variant={getStatusBadgeVariant(task.status)}
                      className="text-[10px] px-1.5 py-0.5"
                    >
                      {getStatusLabel(task.status)}
                    </Badge>
                  ) : (
                   <Badge
                     variant={isStuck ? 'warning' : isIncomplete ? 'warning' : getStatusBadgeVariant(task.status)}
                     className="text-[10px] px-1.5 py-0.5"
                   >
                     {isStuck ? t('labels.needsRecovery') : isIncomplete ? t('labels.needsResume') : getStatusLabel(task.status)}
                   </Badge>
                 )
             )}
            {/* Review reason badge - explains why task needs human review */}
            {reviewReasonInfo && !isStuck && !isIncomplete && (
              <Badge
                variant={reviewReasonInfo.variant}
                className="text-[10px] px-1.5 py-0.5"
              >
                {reviewReasonInfo.label}
              </Badge>
            )}
            {/* Fast Mode badge */}
            {task.metadata?.fastMode && (
              <Badge
                variant="outline"
                className="text-[10px] px-1.5 py-0.5 flex items-center gap-1 bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30"
              >
                <Zap className="h-2.5 w-2.5" />
                {t('metadata.fastMode')}
              </Badge>
            )}
            {/* Category badge with icon */}
            {task.metadata?.category && (
              <Badge
                variant="outline"
                className={cn('text-[10px] px-1.5 py-0', TASK_CATEGORY_COLORS[task.metadata.category])}
              >
                {CategoryIcon[task.metadata.category] && (
                  (() => {
                    const Icon = CategoryIcon[task.metadata.category!];
                    return <Icon className="h-2.5 w-2.5 mr-0.5" />;
                  })()
                )}
                {TASK_CATEGORY_LABELS[task.metadata.category]}
              </Badge>
            )}
            {/* Impact badge - high visibility for important tasks */}
            {task.metadata?.impact && (task.metadata.impact === 'high' || task.metadata.impact === 'critical') && (
              <Badge
                variant="outline"
                className={cn('text-[10px] px-1.5 py-0', TASK_IMPACT_COLORS[task.metadata.impact])}
              >
                {TASK_IMPACT_LABELS[task.metadata.impact]}
              </Badge>
            )}
            {/* Complexity badge */}
            {task.metadata?.complexity && (
              <Badge
                variant="outline"
                className={cn('text-[10px] px-1.5 py-0', TASK_COMPLEXITY_COLORS[task.metadata.complexity])}
              >
                {TASK_COMPLEXITY_LABELS[task.metadata.complexity]}
              </Badge>
            )}
            {/* Priority badge - only show urgent/high */}
            {task.metadata?.priority && (task.metadata.priority === 'urgent' || task.metadata.priority === 'high') && (
              <Badge
                variant="outline"
                className={cn('text-[10px] px-1.5 py-0', TASK_PRIORITY_COLORS[task.metadata.priority])}
              >
                {TASK_PRIORITY_LABELS[task.metadata.priority]}
              </Badge>
            )}
            {/* Security severity - always show */}
            {task.metadata?.securitySeverity && (
              <Badge
                variant="outline"
                className={cn('text-[10px] px-1.5 py-0', TASK_IMPACT_COLORS[task.metadata.securitySeverity])}
              >
                {task.metadata.securitySeverity} {t('metadata.severity')}
              </Badge>
            )}
          </div>
        )}

        {/* Progress section - Phase-aware with animations */}
        {(task.subtasks.length > 0 || hasActiveExecution || isRunning || isStuck) && (
          <div className="mt-4">
            <PhaseProgressIndicator
              phase={executionPhase}
              subtasks={task.subtasks}
              phaseProgress={task.executionProgress?.phaseProgress}
              isStuck={isStuck}
              isRunning={isRunning}
              stoppedPhase={isRunning ? undefined : getStoppedPhase(task)}
            />
          </div>
        )}

        {/* Footer */}
        <div className="mt-4 flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Clock className="h-3 w-3" />
            <span>{relativeTime}</span>
          </div>

          <div className="flex items-center gap-1.5">
            {/* Action buttons */}
            {executionAction.kind === 'daemon_stop' ? (
              <div className="flex flex-col items-end gap-1">
                <Button
                  variant="destructive"
                  size="sm"
                  className="h-7 px-2.5"
                  onClick={(e) => executeAction(executionAction, e)}
                  disabled={daemonStop.isPending}
                  title={daemonStop.isPending ? t('daemonStop.pendingHint') : undefined}
                  data-testid="task-card-daemon-stop"
                >
                  {daemonStop.isPending ? (
                    <>
                      <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
                      {t('daemonStop.stopping')}
                    </>
                  ) : (
                    <>
                      <Square className="mr-1.5 h-3 w-3" />
                      {t('daemonStop.stopOnDaemon')}
                    </>
                  )}
                </Button>
                {daemonStopError && (
                  <p role="alert" className="text-xs text-destructive">{daemonStopError}</p>
                )}
              </div>
            ) : executionAction.kind === 'recover' ? (
              <Button
                variant="warning"
                size="sm"
                className="h-7 px-2.5"
                onClick={(e) => executeAction(executionAction, e)}
                disabled={isRecovering}
              >
                {isRecovering ? (
                  <>
                    <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
                    {t('labels.recovering')}
                  </>
                ) : (
                  <>
                    <RotateCcw className="mr-1.5 h-3 w-3" />
                    {t('actions.recover')}
                  </>
                )}
              </Button>
            ) : executionAction.kind === 'resume' ? (
              <Button
                variant="default"
                size="sm"
                className="h-7 px-2.5"
                onClick={(e) => executeAction(executionAction, e)}
              >
                <Play className="mr-1.5 h-3 w-3" />
                {t('actions.resume')}
              </Button>
            ) : executionAction.kind === 'local_stop' ? (
              <Button
                variant="destructive"
                size="sm"
                className="h-7 px-2.5"
                onClick={(e) => executeAction(executionAction, e)}
              >
                <Square className="mr-1.5 h-3 w-3" />
                {t('actions.stop')}
              </Button>
            ) : executionAction.kind === 'local_start' ? (
              <Button
                variant="default"
                size="sm"
                className="h-7 px-2.5"
                onClick={(e) => executeAction(executionAction, e)}
              >
                <Play className="mr-1.5 h-3 w-3" />
                {t('actions.start')}
              </Button>
            ) : isFailed ? (
              <Button
                variant="default"
                size="sm"
                className="h-7 px-2.5"
                onClick={(e) => handleFix('retry', e)}
                title={t('failedTask.retryHint')}
                data-testid="task-card-retry"
              >
                <RotateCcw className="mr-1.5 h-3 w-3" />
                {t('failedTask.retry')}
              </Button>
            ) : (task.status === 'done' || task.status === 'pr_created') && task.metadata?.prUrl ? (
              <div className="flex gap-1">
                {task.metadata?.prUrl && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 cursor-pointer"
                    onClick={handleViewPR}
                    title={t('tooltips.viewPR')}
                  >
                    <GitPullRequest className="h-3 w-3" />
                  </Button>
                )}
                {!task.metadata?.archivedAt && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 cursor-pointer"
                    onClick={handleArchive}
                    title={t('tooltips.archiveTask')}
                  >
                    <Archive className="h-3 w-3" />
                  </Button>
                )}
              </div>
            ) : task.status === 'done' && !task.metadata?.archivedAt ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2.5 hover:bg-muted-foreground/10"
                onClick={handleArchive}
                title={t('tooltips.archiveTask')}
              >
                <Archive className="mr-1.5 h-3 w-3" />
                {t('actions.archive')}
              </Button>
            ) : null}

            {/* Move to menu for keyboard accessibility (and, for a failed task, the Fix options) */}
            {(statusMenuItems || isFailed) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 w-7 p-0"
                    onClick={(e) => e.stopPropagation()}
                    aria-label={t('actions.taskActions')}
                  >
                    <MoreVertical className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
                  {isFailed && (
                    <>
                      <DropdownMenuLabel>{t('failedTask.fix')}</DropdownMenuLabel>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onClick={() => handleFix('retry')} data-testid="task-card-menu-retry">
                        <RotateCcw className="mr-2 h-3.5 w-3.5" />
                        {t('failedTask.retry')}
                      </DropdownMenuItem>
                      {task.subtasks.length > 0 && (
                        <DropdownMenuItem onClick={() => handleFix('replan')} data-testid="task-card-menu-replan">
                          <ListRestart className="mr-2 h-3.5 w-3.5" />
                          {t('failedTask.replan')}
                        </DropdownMenuItem>
                      )}
                    </>
                  )}
                  {statusMenuItems && (
                    <>
                      {isFailed && <DropdownMenuSeparator />}
                      <DropdownMenuLabel>{t('actions.moveTo')}</DropdownMenuLabel>
                      <DropdownMenuSeparator />
                      {statusMenuItems}
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
        {/* Close content wrapper for selectable mode */}
        </div>
        {/* Close flex container for selectable mode */}
        </div>
      </CardContent>
    </Card>
  );
}, taskCardPropsAreEqual);

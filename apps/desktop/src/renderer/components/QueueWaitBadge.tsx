// zeenha fork: explain the current queue owner's decisions without inspecting providers.
import { Hourglass } from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { Task } from '../../shared/types';
import type { QueueDependencyBlockerInfo, QueueDiagnosticsOwner } from '../../shared/types/task-queue';
import { formatUntil } from '../lib/format-queue-time';
import { selectTaskWaitDiagnostic, useTaskQueueStore } from '../stores/task-queue-store';
import { useTaskStore } from '../stores/task-store';
import { Badge } from './ui/badge';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';

interface QueueWaitBadgeProps {
  task: Task;
  onOpenTask?: (task: Task) => void;
}

type WaitBadgeData = NonNullable<ReturnType<typeof selectTaskWaitDiagnostic>> & {
  ownerKind?: QueueDiagnosticsOwner['kind'];
  parallel?: { running: number; limit: number };
};

function stopPropagation(event: SyntheticEvent) {
  event.stopPropagation();
}

function Blocker({ blocker, projectId, onOpenTask }: {
  blocker: QueueDependencyBlockerInfo;
  projectId: string;
  onOpenTask?: (task: Task) => void;
}) {
  const { t } = useTranslation('tasks');
  const resolvedTask = useTaskStore((s) => s.tasks.find((task) => task.projectId === projectId && task.id === blocker.taskId));
  const actionNeeded = blocker.reason === 'failed' || blocker.reason === 'missing' || blocker.reason === 'archived';
  const title = blocker.title || blocker.taskId;

  return (
    <li className="break-words">
      {resolvedTask && onOpenTask ? (
        <button
          type="button"
          data-testid="task-card-queue-wait-blocker"
          className="text-left font-medium underline underline-offset-2 hover:text-primary"
          onPointerDown={stopPropagation}
          onKeyDown={stopPropagation}
          onClick={(event) => {
            event.stopPropagation();
            onOpenTask(resolvedTask);
          }}
        >
          {title}
        </button>
      ) : <span className="font-medium">{title}</span>}
      <p className="text-muted-foreground">{t(`tasks:dependencies.reason.${blocker.reason}`)}</p>
      {actionNeeded && <p className="text-warning">{t('tasks:queueWait.actionNeeded')}</p>}
    </li>
  );
}

export function QueueWaitBadge({ task, onOpenTask }: QueueWaitBadgeProps) {
  const { t, i18n } = useTranslation('tasks');
  const [open, setOpen] = useState(false);
  const waitKey = useTaskQueueStore((state) => {
    if (task.status !== 'queue' || task.metadata?.archivedAt) return undefined;
    const wait = selectTaskWaitDiagnostic(state, task.projectId, task.id);
    if (!wait) return undefined;
    const result = state.diagnosticsByProject[task.projectId];
    const snapshot = result.state === 'ok' ? result.snapshot : undefined;
    // Select primitives and only the counts this card actually displays. Never
    // subscribe to the full queue state, owner token or provider errors.
    const parallel = wait.status === 'ok' && wait.diagnostic.reasons.includes('parallel_limit') && snapshot
      ? { running: snapshot.inProgressCount, limit: snapshot.maxParallelTasks }
      : undefined;
    const ownerKind = result.state === 'ok' ? result.snapshot.owner.kind : result.owner?.kind;
    return JSON.stringify({ ...wait, ownerKind, parallel } satisfies WaitBadgeData);
  });
  if (!waitKey) return null;

  const wait = JSON.parse(waitKey) as WaitBadgeData;
  const diagnostic = wait.status === 'ok' ? wait.diagnostic : undefined;
  const primary = diagnostic?.primary ?? wait.status;
  const label = wait.status === 'ok' ? t(`tasks:queueWait.reasons.${wait.diagnostic.primary}.label`)
    : wait.status === 'not_evaluated' ? t('tasks:queueWait.state.notEvaluated')
    : wait.status === 'diagnostics_stale' ? t('tasks:queueWait.state.stale')
    : t('tasks:queueWait.state.unavailable');
  const retryAt = diagnostic?.retryAt;
  const retryKind = diagnostic?.retryKind;
  const retryText = (retryKind === 'known_reset' || retryKind === 'estimated_backoff') && retryAt !== undefined
    ? t(`tasks:queueWait.retry.${retryKind}`, { time: formatUntil(retryAt, i18n.language) })
    : t('tasks:queueWait.retry.unavailable');

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Badge variant="outline" data-testid="task-card-queue-wait" data-reason={primary} className="p-0">
        <PopoverTrigger
          className="inline-flex items-center gap-1 rounded-md px-2.5 py-0.5 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          onPointerDown={stopPropagation}
          onKeyDown={stopPropagation}
          onClick={stopPropagation}
        >
          <Hourglass className="h-3 w-3 shrink-0" aria-hidden="true" />
          {label}
        </PopoverTrigger>
      </Badge>
      <PopoverContent
        aria-label={label}
        align="start"
        onClick={stopPropagation}
        onPointerDown={stopPropagation}
        onKeyDown={stopPropagation}
        className="max-h-[var(--radix-popover-content-available-height)] overflow-y-auto text-sm"
      >
        {wait.ownerKind && (
          <p className="mb-2 text-xs text-muted-foreground">{t(`tasks:queueWait.ownerLabel.${wait.ownerKind}`)}</p>
        )}
        {wait.status === 'ok' ? (
          <ul className="space-y-2">
            {wait.diagnostic.reasons.map((reason) => (
              <li key={reason}>
                <p className="font-medium">{t(`tasks:queueWait.reasons.${reason}.label`)}</p>
                <p className="text-muted-foreground">{t(`tasks:queueWait.reasons.${reason}.hint`)}</p>
                {reason === 'dependencies' && !!diagnostic?.blockers?.length && (
                  <>
                    <p className="mt-2 font-medium">{t('tasks:queueWait.blockersTitle')}</p>
                    <ul className="ml-3 space-y-1">
                      {diagnostic.blockers.map((blocker) => (
                        <Blocker
                          key={blocker.taskId}
                          blocker={blocker}
                          projectId={task.projectId}
                          onOpenTask={onOpenTask && ((target) => {
                            setOpen(false);
                            onOpenTask(target);
                          })}
                        />
                      ))}
                    </ul>
                  </>
                )}
                {(reason === 'file_overlap' || reason === 'unmerged_overlap') && diagnostic?.overlapsWith && (
                  <p>{t('tasks:overlap.waitingFor', { title: diagnostic.overlapsWith.title })}</p>
                )}
                {reason === 'account_capacity' && <p>{retryText}</p>}
                {reason === 'parallel_limit' && wait.parallel && (
                  <p>{t('tasks:queueWait.parallelCount', wait.parallel)}</p>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p>{wait.status === 'not_evaluated'
            ? t('tasks:queueWait.state.notEvaluatedHint')
            : t(`tasks:queueWait.state.details.${wait.detail}`)}</p>
        )}
      </PopoverContent>
    </Popover>
  );
}

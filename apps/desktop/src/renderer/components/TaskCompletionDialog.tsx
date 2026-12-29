import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useCompletionGateStore } from '../stores/completion-gate-store';
import { useTaskStore } from '../stores/task-store';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui/alert-dialog';

const MAX_LISTED = 5;

/** zeenha fork: the user's explicit approval for a task that is unfinished or was not approved by QA. */
export function TaskCompletionDialog() {
  const { t } = useTranslation(['dialogs', 'common']);
  const pending = useCompletionGateStore((state) => state.pending);
  const taskTitle = useTaskStore((state) => state.tasks.find((task) => task.id === pending?.taskId)?.title);
  if (!pending) return null;

  const { gaps, answer } = pending;
  const unfinished = gaps.unfinishedSubtasks;

  return (
    <AlertDialog open onOpenChange={(open) => !open && answer(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            <AlertTriangle className="h-5 w-5 text-warning" />
            {t('dialogs:taskCompletion.title')}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="text-sm text-muted-foreground space-y-3">
              {taskTitle && <p className="font-medium text-foreground">{taskTitle}</p>}
              {gaps.totalSubtasks === 0 && <p>{t('dialogs:taskCompletion.noPlan')}</p>}
              {unfinished.length > 0 && (
                <div>
                  <p>{t('dialogs:taskCompletion.unfinished', { unfinished: unfinished.length, total: gaps.totalSubtasks })}</p>
                  <ul className="mt-1 list-disc ps-5">
                    {unfinished.slice(0, MAX_LISTED).map((subtask) => (
                      <li key={subtask.id} className="line-clamp-2">{subtask.title}</li>
                    ))}
                  </ul>
                  {unfinished.length > MAX_LISTED && (
                    <p className="ps-5">{t('dialogs:taskCompletion.more', { more: unfinished.length - MAX_LISTED })}</p>
                  )}
                </div>
              )}
              {gaps.qa !== 'approved' && (
                <p>{t(gaps.qa === 'missing' ? 'dialogs:taskCompletion.qaMissing' : 'dialogs:taskCompletion.qaNotApproved')}</p>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:buttons.cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={() => answer(true)}>{t('dialogs:taskCompletion.accept')}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * zeenha fork: shown when a task stopped on a question only the user can answer
 * (shared/utils/owner-decision.ts). Saves the answer with the task, then starts it.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { HelpCircle, Loader2 } from 'lucide-react';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { persistUpdateTask, replanFailedTask, startTaskOrQueue } from '../../stores/task-store';
import type { OwnerDecisionRequest } from '../../../shared/utils/owner-decision';
import type { Task } from '../../../shared/types';

interface OwnerDecisionPanelProps {
  task: Task;
}

export function OwnerDecisionPanel({ task }: OwnerDecisionPanelProps) {
  const { t } = useTranslation(['tasks']);
  const [request, setRequest] = useState<OwnerDecisionRequest | null>(null);
  const [other, setOther] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setRequest(null);
    window.electronAPI
      .getOpenDecision(task.id)
      .then((result) => {
        if (!cancelled && result.success) setRequest(result.data ?? null);
      })
      .catch(() => {
        // The failure reason on the task still names the question.
      });
    return () => {
      cancelled = true;
    };
  }, [task.id]);

  if (!request) return null;

  const answer = async (value: string) => {
    setBusy(true);
    setError(null);
    try {
      const ownerDecisions = [...(task.metadata?.ownerDecisions ?? []), { question: request.question, answer: value }];
      if (!(await persistUpdateTask(task.id, { metadata: { ownerDecisions } }))) {
        setError(t('tasks:ownerDecision.saveFailed'));
        return;
      }
      // The plan implements the recommended option, so another answer needs a new
      // one. A task that already has code changes keeps its plan.
      const replan = task.status === 'error' && value !== request.recommended;
      const result = replan ? await replanFailedTask(task.id) : await startTaskOrQueue(task.id);
      if (!result.success) setError(result.error ?? t('tasks:wizard.errors.startFailed'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('tasks:wizard.errors.startFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-md border border-warning/40 bg-warning/10 p-3 space-y-3" data-testid="owner-decision-panel">
      <div className="flex items-center gap-2 text-sm font-medium">
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <HelpCircle className="h-4 w-4" />}
        {t('tasks:ownerDecision.title')}
      </div>
      <p className="text-sm whitespace-pre-wrap break-words" dir="auto">{request.question}</p>
      <div className="space-y-2">
        {request.options.map((option) => (
          <div key={option.value} className="space-y-1">
            <Button
              size="sm"
              variant={option.value === request.recommended ? 'default' : 'outline'}
              className="h-auto whitespace-normal text-start"
              disabled={busy}
              onClick={() => answer(option.value)}
            >
              {option.value === request.recommended
                ? t('tasks:ownerDecision.recommended', { option: option.value })
                : option.value}
            </Button>
            {option.effect && <p className="text-xs text-muted-foreground" dir="auto">{option.effect}</p>}
          </div>
        ))}
      </div>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (other.trim()) void answer(other.trim());
        }}
      >
        <Input
          className="h-8"
          dir="auto"
          value={other}
          disabled={busy}
          onChange={(e) => setOther(e.target.value)}
          placeholder={t('tasks:ownerDecision.otherPlaceholder')}
          aria-label={t('tasks:ownerDecision.otherPlaceholder')}
        />
        <Button type="submit" size="sm" variant="outline" disabled={busy || !other.trim()}>
          {t('tasks:ownerDecision.send')}
        </Button>
      </form>
      <p className="text-xs text-muted-foreground">{t('tasks:ownerDecision.hint')}</p>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

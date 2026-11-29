import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Task } from '../../../shared/types';
import type { TaskVerificationEvidenceView } from '../../../shared/types/verification-evidence';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';

type EvidenceScope = Pick<Task, 'projectId' | 'specId'>;

type EvidenceLoad =
  | { state: 'loading' | 'error' }
  | { state: 'loaded'; evidence: TaskVerificationEvidenceView };

const stateVariants = {
  verified_fresh: 'success',
  fallback: 'warning',
  failed: 'destructive',
  skipped: 'secondary',
  unavailable: 'outline',
} as const;

// zeenha fork: show reviewers which snapshot and base the automated checks actually tested.
export function TaskVerificationEvidence({ task, open }: { task: EvidenceScope; open: boolean }) {
  if (!open) return null;
  const { projectId, specId } = task;
  // Reset before painting a different task, even if it shares a spec ID.
  return <VerificationPanel key={JSON.stringify([projectId, specId])} projectId={projectId} specId={specId} />;
}

function VerificationPanel({ projectId, specId }: EvidenceScope) {
  const { t } = useTranslation('tasks');
  const titleId = useId();
  const [loadState, setLoadState] = useState<EvidenceLoad>({ state: 'loading' });
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const result = await window.electronAPI?.getTaskVerificationEvidence?.(projectId, specId);
        if (cancelled) return;
        if (!result?.success || !result.data) {
          setLoadState({ state: 'error' });
        } else {
          setLoadState({ state: 'loaded', evidence: result.data });
        }
      } catch {
        if (!cancelled) setLoadState({ state: 'error' });
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [projectId, specId, revision]);

  return (
    <section aria-labelledby={titleId} className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 id={titleId} className="text-sm font-semibold">{t('tasks:verificationEvidence.title')}</h3>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loadState.state === 'loading'}
          onClick={() => {
            setLoadState({ state: 'loading' });
            setRevision((value) => value + 1);
          }}
        >
          {t('tasks:verificationEvidence.refresh')}
        </Button>
      </div>
      {loadState.state === 'loading' && (
        <p role="status" className="text-sm text-muted-foreground">{t('tasks:verificationEvidence.loading')}</p>
      )}
      {loadState.state === 'error' && (
        <p role="alert" className="text-sm text-destructive">{t('tasks:verificationEvidence.loadError')}</p>
      )}
      {loadState.state === 'loaded' && <EvidenceDetails evidence={loadState.evidence} />}
    </section>
  );
}

function EvidenceDetails({ evidence }: { evidence: TaskVerificationEvidenceView }) {
  const { t, i18n } = useTranslation('tasks');
  const { state, reason, baseRef, fetchSucceeded, baseMode, commandCount, failedCommandIndex } = evidence;
  const checkedAt = evidence.finishedAt ?? evidence.startedAt;
  const formatDate = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
  const shortFields = (['taskHead', 'testedTree', 'baseCommit', 'configFingerprint'] as const)
    .flatMap((field) => {
      const value = evidence[field];
      return value ? [{ field, value }] : [];
    });
  const hasBaseDetails = fetchSucceeded !== undefined || baseMode !== undefined;

  return (
    <>
      <Badge variant={stateVariants[state]}>{t(`tasks:verificationEvidence.states.${state}`)}</Badge>
      {reason && <p className="text-sm text-muted-foreground">{t(`tasks:verificationEvidence.reasons.${reason}`)}</p>}
      {(shortFields.length > 0 || baseRef || hasBaseDetails || checkedAt) && (
        <dl className="flex flex-wrap gap-x-6 gap-y-2 rounded-md border border-border px-3 py-2 text-xs">
          {shortFields.map(({ field, value }) => (
            <div key={field}>
              <dt className="text-muted-foreground">{t(`tasks:verificationEvidence.fields.${field}`)}</dt>
              <dd className="font-mono" title={value}>{value.slice(0, 12)}</dd>
            </div>
          ))}
          {baseRef && (
            <div>
              <dt className="text-muted-foreground">{t('tasks:verificationEvidence.fields.baseRef')}</dt>
              <dd className="break-all font-mono">{baseRef.replace(/^refs\/(heads|remotes)\//, '')}</dd>
            </div>
          )}
          {hasBaseDetails && (
            <div>
              <dt className="text-muted-foreground">{t('tasks:verificationEvidence.fields.baseFetched')}</dt>
              <dd>
                {fetchSucceeded !== undefined && (
                  <span className="block">{t(`tasks:verificationEvidence.values.${fetchSucceeded ? 'fetched' : 'notFetched'}`)}</span>
                )}
                {baseMode && <span>{t(`tasks:verificationEvidence.baseModes.${baseMode}`)}</span>}
              </dd>
            </div>
          )}
          {checkedAt && (
            <div>
              <dt className="text-muted-foreground">{t('tasks:verificationEvidence.fields.checkedAt')}</dt>
              <dd><time dateTime={checkedAt}>{formatDate.format(new Date(checkedAt))}</time></dd>
            </div>
          )}
        </dl>
      )}
      {failedCommandIndex != null && commandCount !== undefined && (
        <p className="text-sm text-muted-foreground">
          {t('tasks:verificationEvidence.fields.failedCommand', { index: failedCommandIndex + 1, count: commandCount })}
        </p>
      )}
      {evidence.dirtyAtRun && <p className="text-sm text-muted-foreground">{t('tasks:verificationEvidence.dirtyAtRunNote')}</p>}
    </>
  );
}

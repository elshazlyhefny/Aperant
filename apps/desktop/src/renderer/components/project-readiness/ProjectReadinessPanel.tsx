import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  MinusCircle,
  RefreshCw,
  ShieldQuestion,
  XCircle,
  type LucideIcon
} from 'lucide-react';
import { Button } from '../ui/button';
import { cn } from '../../lib/utils';
import type {
  ReadinessCheck,
  ReadinessCheckCode,
  ReadinessFixAction,
  ReadinessReport,
  ReadinessStatus
} from '../../../shared/types';

/**
 * zeenha fork: shows the read-only project readiness check. It only reads the
 * report from the main process and offers links into settings; it never changes
 * settings itself, so it has no inputs and no sandbox mode selector.
 */

interface ProjectReadinessPanelProps {
  projectId: string;
  onOpenSettings: (action: ReadinessFixAction) => void;
}

type PanelState =
  | { kind: 'loading' }
  | { kind: 'error'; error: string }
  | { kind: 'done'; report: ReadinessReport };

/** Check titles, so dotted codes are never interpolated into key paths. */
const CODE_KEY: Record<ReadinessCheckCode, string> = {
  'git.repository': 'gitRepository',
  'git.commit': 'gitCommit',
  'git.base_ref': 'gitBaseRef',
  'credentials.spec': 'credentialsSpec',
  'credentials.planning': 'credentialsPlanning',
  'credentials.coding': 'credentialsCoding',
  'credentials.qa': 'credentialsQa',
  'credentials.remote': 'credentialsRemote',
  'sandbox.mode': 'sandboxMode'
};

/** Translations for the `source` param the main process reports. */
const SOURCE_KEY: Record<string, string> = {
  project: 'project',
  '.aperant.json': 'aperantJson',
  detected: 'detected',
  default: 'default',
  defaultTaskAgent: 'defaultTaskAgent',
  mixedProfile: 'mixedProfile',
  legacy: 'legacy'
};

const STATUS_STYLE: Record<ReadinessStatus, { icon: LucideIcon; className: string }> = {
  valid: { icon: CheckCircle2, className: 'text-success' },
  unavailable: { icon: XCircle, className: 'text-destructive' },
  unverified: { icon: ShieldQuestion, className: 'text-info' },
  warning: { icon: AlertTriangle, className: 'text-warning' },
  not_applicable: { icon: MinusCircle, className: 'text-muted-foreground' }
};

export function ProjectReadinessPanel({ projectId, onOpenSettings }: ProjectReadinessPanelProps) {
  const { t } = useTranslation('tasks');
  const [state, setState] = useState<PanelState>({ kind: 'loading' });
  const [runNonce, setRunNonce] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runNonce reruns the check on demand
  useEffect(() => {
    let cancelled = false;
    // Clear the previous result so another project's checks never show.
    setState({ kind: 'loading' });
    window.electronAPI
      .checkProjectReadiness(projectId)
      .then((result) => {
        if (cancelled) return;
        if (!result.success || !result.data) {
          setState({ kind: 'error', error: result.error ?? '' });
        } else if (result.data.projectId === projectId) {
          setState({ kind: 'done', report: result.data });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ kind: 'error', error: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, runNonce]);

  const rerun = () => setRunNonce((n) => n + 1);
  const checking = state.kind === 'loading';

  const interpolate = (check: ReadinessCheck): Record<string, string | number | boolean> => {
    const params: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(check.params ?? {})) params[key] = value ?? '';
    const source = check.params?.source;
    if (typeof source === 'string' && SOURCE_KEY[source]) params.source = t(`readiness.sources.${SOURCE_KEY[source]}`);
    if (check.params && check.params.installHint === null) params.installHint = check.params.tool ?? '';
    return params;
  };

  return (
    <div className="space-y-4" data-testid="project-readiness-panel">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-medium" role="status">
          {state.kind === 'loading' && (
            <>
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              <span>{t('readiness.checking')}</span>
            </>
          )}
          {state.kind === 'done' && (
            <span
              data-testid="readiness-summary"
              className={state.report.ready ? 'text-success' : 'text-destructive'}
            >
              {state.report.ready ? t('readiness.ready') : t('readiness.notReady')}
            </span>
          )}
          {state.kind === 'error' && (
            <span data-testid="readiness-error" className="text-destructive">
              {t('readiness.loadError', { error: state.error })}
            </span>
          )}
        </div>
        <Button variant="outline" size="sm" onClick={rerun} disabled={checking}>
          <RefreshCw className={cn('mr-2 h-4 w-4', checking && 'animate-spin')} />
          {state.kind === 'error' ? t('readiness.retry') : t('readiness.rerun')}
        </Button>
      </div>

      {state.kind === 'done' && (
        <>
          <ul className="space-y-2">
            {state.report.checks.map((check) => {
              const { icon: Icon, className } = STATUS_STYLE[check.status];
              const params = interpolate(check);
              const fix = check.fixAction;
              return (
                <li
                  key={check.code}
                  data-testid={`readiness-check-${check.code}`}
                  data-status={check.status}
                  className="rounded-md border border-border p-3"
                >
                  <div className="flex items-start gap-3">
                    <Icon
                      data-testid={`readiness-status-${check.status}`}
                      className={cn('mt-0.5 h-4 w-4 shrink-0', className)}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">{t(`readiness.checks.${CODE_KEY[check.code]}`)}</span>
                        <span className={cn('text-xs', className)}>{t(`readiness.status.${check.status}`)}</span>
                      </div>
                      <p className="text-sm text-muted-foreground">{t(`readiness.messages.${check.messageKey}`, params)}</p>
                      {check.guidanceKey && (
                        <p className="text-xs text-muted-foreground">{t(`readiness.guidance.${check.guidanceKey}`, params)}</p>
                      )}
                      {fix && (
                        <Button
                          variant="link"
                          size="sm"
                          className="h-auto px-0"
                          onClick={() => onOpenSettings(fix)}
                        >
                          {t(`readiness.fix.${fix.section}`)}
                        </Button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="text-xs text-muted-foreground">
            {t('readiness.checkedAt', { time: new Date(state.report.checkedAt).toLocaleTimeString() })}
          </p>
        </>
      )}
    </div>
  );
}

/** zeenha fork: explain the daemon's last queue decisions without running a queue pass. */
import { hostname as osHostname } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import type {
  QueuedTaskDiagnostic, QueueDiagnosticsUnavailableDetail, QueueWaitDiagnosticsResult, QueueWaitReasonCode,
} from '../../shared/types/task-queue';
import { isQueueLockPidAlive, readLockHolder } from '../utils/project-queue-lock';
import { evaluateOwnerDiagnostics, readQueueDiagnosticsSnapshot } from '../utils/queue-diagnostics-file';
import { createPreflightRedactor } from './preflight';
import { AUTO_BUILD_PATH } from './shared';
import { listHeadlessTasks, resolveSpecId } from './task-store';

interface QueueWhyOptions {
  projectPath: string;
  projectId: string;
  specQuery?: string;
  now?: () => number;
  hostname?: string;
  isPidAlive?: (pid: number) => boolean;
}

type UnavailableDiagnostics = Exclude<QueueWaitDiagnosticsResult, { state: 'ok' }>;
type QueueWhyReport =
  | { specId: string; status: string; queued: false }
  | ({ version: 1; tasks: QueuedTaskDiagnostic[]; specId?: string; status?: 'queue' } & (
      UnavailableDiagnostics | {
        projectId: string;
        state: 'ok';
        owner: NonNullable<UnavailableDiagnostics['owner']>;
        evaluatedAt: number;
        maxParallelTasks: number;
        inProgressCount: number;
        evaluated?: false;
      }
    ));

const redactUrls = createPreflightRedactor([]);

function sanitize(text: string, redact = redactUrls): string {
  // Titles are free-form. Mask common credential formats without reading any auth configuration.
  return redact(stripVTControlCharacters(text))
    .replace(/\b(Bearer)\s+[\w.+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{12,}/g, '[REDACTED]')
    .replace(/[\r\n]+/g, ' ');
}

export function explainQueue({
  projectPath, projectId, specQuery, now = Date.now, hostname = osHostname(), isPidAlive = isQueueLockPidAlive,
}: QueueWhyOptions): QueueWhyReport | { error: string } {
  let specId: string | undefined;
  if (specQuery !== undefined) {
    const tasks = listHeadlessTasks({ path: projectPath, id: projectId, autoBuildPath: AUTO_BUILD_PATH });
    const resolved = resolveSpecId(tasks, specQuery);
    if ('error' in resolved) return { error: sanitize(resolved.error) };
    specId = resolved.specId;
    const status = tasks.find((task) => task.specId === specId)?.status ?? 'unknown';
    if (status !== 'queue') return { specId: sanitize(specId), status, queued: false };
  }

  const snapshot = readQueueDiagnosticsSnapshot(projectPath);
  // Read the lock last so a turnover between the two reads won't validate the outgoing owner's snapshot.
  const holder = readLockHolder(projectPath);
  const result = evaluateOwnerDiagnostics({ projectId, projectPath, snapshot, holder, now: now(), hostname, isPidAlive });
  // Without an ownToken this reader cannot own the queue. Fail closed if that contract changes.
  if ('kind' in result) return { version: 1, projectId: sanitize(projectId), state: 'owner_unavailable', detail: 'no_snapshot', tasks: [] };

  const redact = createPreflightRedactor([holder?.token, snapshot?.owner.token].filter((token) => token !== undefined));
  const clean = (text: string) => sanitize(text, redact);
  const base = {
    version: 1 as const,
    projectId: clean(projectId),
    ...(specId === undefined ? {} : { specId: clean(specId), status: 'queue' as const }),
  };
  if (result.state !== 'ok') {
    const { state, detail, owner, evaluatedAt } = result;
    return {
      ...base, state, detail, evaluatedAt, tasks: [],
      owner: owner && { kind: owner.kind, label: clean(owner.label) },
    };
  }

  const { owner, evaluatedAt, maxParallelTasks, inProgressCount } = result.snapshot;
  const tasks = result.snapshot.tasks
    .filter((task) => specId === undefined || task.taskId === specId)
    .map((task) => ({
      ...task,
      taskId: clean(task.taskId),
      projectId: base.projectId,
      blockers: task.blockers?.map((blocker) => ({ ...blocker, taskId: clean(blocker.taskId), title: clean(blocker.title) })),
      holdUntilTaskId: task.holdUntilTaskId === undefined ? undefined : clean(task.holdUntilTaskId),
      overlapsWith: task.overlapsWith && {
        taskId: clean(task.overlapsWith.taskId), title: clean(task.overlapsWith.title),
      },
    }));
  return {
    ...base, state: 'ok', evaluatedAt, maxParallelTasks, inProgressCount, tasks,
    owner: { kind: owner.kind, label: clean(owner.label) },
    ...(specId !== undefined && tasks.length === 0 ? { evaluated: false } : {}),
  };
}

export function renderQueueWhyJson(report: QueueWhyReport): string {
  return `${JSON.stringify(report)}\n`;
}

const unavailableMessages: Record<QueueDiagnosticsUnavailableDetail, string> = {
  no_daemon: 'Queue diagnostics unavailable: no serve daemon is running',
  desktop_owner: 'Queue diagnostics unavailable: the desktop app runs this queue; see the board',
  no_snapshot: 'Queue diagnostics unavailable: the daemon has not published a readable snapshot',
  token_mismatch: 'Queue diagnostics are stale: the queue owner changed',
  too_old: 'Queue diagnostics are stale: the snapshot is outside the freshness window',
  holder_stale: 'Queue diagnostics are stale: the queue lock holder is stale',
  other_project: 'Queue diagnostics are stale: the snapshot belongs to another project',
};

const blockerMessages: Record<NonNullable<QueuedTaskDiagnostic['blockers']>[number]['reason'], string> = {
  not_finished: 'not finished',
  pr_not_merged: 'pull request not merged',
  failed: 'failed',
  missing: 'missing',
  archived: 'archived',
};

function retryMessage({ retryAt, retryKind }: QueuedTaskDiagnostic): string {
  const retry = new Date(retryAt ?? Number.NaN);
  if (!Number.isNaN(retry.getTime())) {
    if (retryKind === 'known_reset') return `known reset at ${retry.toISOString()}`;
    if (retryKind === 'estimated_backoff') return `estimated retry around ${retry.toISOString()}`;
  }
  return 'retry time unavailable';
}

function reasonMessage(
  reason: QueueWaitReasonCode, task: QueuedTaskDiagnostic, inProgressCount: number, maxParallelTasks: number,
): string {
  switch (reason) {
    case 'dependencies': {
      const blockers = task.blockers?.map(({ taskId, title, reason }) => `${taskId} (${title}) ${blockerMessages[reason]}`);
      return blockers?.length ? `waiting for dependencies: ${blockers.join('; ')}` : 'waiting for dependencies';
    }
    case 'overlap_hold':
      return task.holdUntilTaskId ? `held until ${task.holdUntilTaskId} finishes` : 'held behind another task';
    case 'file_overlap':
      return task.overlapsWith
        ? `waiting for running task ${task.overlapsWith.taskId} (${task.overlapsWith.title}), which changes the same files`
        : 'waiting for a running task that changes the same files';
    case 'unmerged_overlap':
      return task.overlapsWith
        ? `waiting for ${task.overlapsWith.taskId} (${task.overlapsWith.title}) to be merged, which changed the same code`
        : 'waiting for a finished task that changed the same code to be merged';
    case 'scheduled': return 'waiting for the scheduler';
    case 'starting': return 'the queue owner is starting this task';
    case 'promotion_failed': return 'the last start attempt failed';
    case 'account_capacity': return `waiting for account capacity, ${retryMessage(task)}`;
    case 'parallel_limit': return `parallel limit reached (${inProgressCount}/${maxParallelTasks})`;
    case 'awaiting_pass': return 'waiting for the next queue pass';
    case 'owner_unavailable': return 'queue diagnostics unavailable';
    case 'diagnostics_stale': return 'queue diagnostics are stale';
  }
}

export function renderQueueWhyText(report: QueueWhyReport): string {
  if (!('state' in report)) return `${report.specId}: not queued (status: ${report.status})\n`;
  const prefix = report.specId === undefined ? '' : `${report.specId}: `;
  if (report.state !== 'ok') return `${prefix}${unavailableMessages[report.detail]}\n`;
  if (report.evaluated === false) return `${prefix}not evaluated by the daemon yet\n`;
  if (report.tasks.length === 0) return 'No queued tasks in the daemon snapshot\n';
  return report.tasks.map((task) => {
    const codes = new Set([task.primary, ...task.reasons]);
    const messages = Array.from(codes, (code) => reasonMessage(code, task, report.inProgressCount, report.maxParallelTasks));
    return `${task.taskId}: ${messages.join('; ')}\n`;
  }).join('');
}

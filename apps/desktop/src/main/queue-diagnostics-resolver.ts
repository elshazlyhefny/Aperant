/** zeenha fork: read wait reasons from the active owner without taking the lock or running a queue pass. */
import { hostname } from 'node:os';
import type { QueueDiagnosticsSnapshot, QueueWaitDiagnosticsResult } from '../shared/types/task-queue';
import { getHeldQueueLockToken } from './desktop-queue-lock';
import { projectStore } from './project-store';
import { type TaskQueueManager, taskQueueManager } from './task-queue-manager';
import { isQueueLockPidAlive, readLockHolder, type QueueLockHolder } from './utils/project-queue-lock';
import { evaluateOwnerDiagnostics, readQueueDiagnosticsSnapshot, stripOwnerToken } from './utils/queue-diagnostics-file';

interface QueueDiagnosticsDeps {
  getProject: (projectId: string) => { path: string } | undefined;
  manager: Pick<TaskQueueManager, 'getQueueDiagnostics'>;
  readLockHolder: (projectPath: string) => QueueLockHolder | null;
  readSnapshot: (projectPath: string) => QueueDiagnosticsSnapshot | null;
  getOwnToken: (projectPath: string) => string | undefined;
  now: () => number;
  hostname: () => string;
  isPidAlive: (pid: number) => boolean;
}

const defaultDeps: QueueDiagnosticsDeps = {
  getProject: (projectId) => projectStore.getProject(projectId),
  manager: taskQueueManager,
  readLockHolder,
  readSnapshot: readQueueDiagnosticsSnapshot,
  getOwnToken: getHeldQueueLockToken,
  now: Date.now,
  hostname,
  isPidAlive: isQueueLockPidAlive,
};

export function resolveQueueWaitDiagnostics(
  projectId: string,
  deps: QueueDiagnosticsDeps = defaultDeps
): QueueWaitDiagnosticsResult {
  const unavailable = { state: 'owner_unavailable', projectId, detail: 'no_snapshot' } as const;
  try {
    const project = deps.getProject(projectId);
    if (!project) return unavailable;
    const projectPath = project.path;
    let holder = deps.readLockHolder(projectPath);
    if (!holder || holder.token === deps.getOwnToken(projectPath)) {
      const snapshot = deps.manager.getQueueDiagnostics(projectId, { kind: 'desktop', label: 'desktop app' }, deps.now());
      return { state: 'ok', snapshot: stripOwnerToken(snapshot) };
    }

    let snapshot: QueueDiagnosticsSnapshot | null = null;
    if (holder.kind === 'daemon') {
      snapshot = deps.readSnapshot(projectPath);
      // Check the lock again after reading the snapshot so turnover can't validate the outgoing owner's data.
      holder = deps.readLockHolder(projectPath);
    }
    const result = evaluateOwnerDiagnostics({
      projectId, projectPath, holder, snapshot, now: deps.now(), hostname: deps.hostname(), isPidAlive: deps.isPidAlive,
    });
    // Local ownership was handled above. The evaluator only returns `own` with an ownToken.
    return 'kind' in result ? unavailable : result;
  } catch {
    return unavailable;
  }
}

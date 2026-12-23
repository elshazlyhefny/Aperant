/**
 * zeenha fork: the daemon writes its queue decisions here so the CLI and the
 * desktop can explain wait reasons without evaluating an inactive queue.
 * Keep this module Electron-free and use the same freshness rules in both readers.
 */

import { mkdirSync, readFileSync, realpathSync, rmSync } from 'fs';
import path from 'path';
import { z } from 'zod';
import {
  QUEUE_RETRY_KINDS,
  QUEUE_WAIT_REASON_CODES,
  type QueueDiagnosticsSnapshot,
  type QueuedTaskDiagnostic,
  type QueueWaitDiagnosticsResult
} from '../../shared/types/task-queue';
import { writeFileAtomicSync } from './atomic-file';
import { formatLockHolder, getQueueLockPath, isQueueLockHolderStale, type QueueLockHolder } from './project-queue-lock';

export const QUEUE_DIAGNOSTICS_FILE = 'queue-diagnostics.json';
// Allow several missed 30s safety passes, but expire diagnostics on the same
// two-minute timescale as a stale queue lock heartbeat.
export const QUEUE_DIAGNOSTICS_MAX_AGE_MS = 2 * 60_000;
const MAX_FUTURE_SKEW_MS = 5_000;

const taskSchema = z.object({
  taskId: z.string(),
  projectId: z.string(),
  primary: z.string(),
  reasons: z.array(z.string()),
  position: z.number().optional(),
  blockers: z.array(z.object({
    taskId: z.string(),
    title: z.string(),
    reason: z.enum(['not_finished', 'pr_not_merged', 'failed', 'missing', 'archived'])
  })).optional(),
  holdUntilTaskId: z.string().optional(),
  overlapsWith: z.object({ taskId: z.string(), title: z.string() }).optional(),
  retryAt: z.number().optional(),
  retryKind: z.string().optional()
});

// Only carry declared fields across the process boundary (no raw provider errors).
const snapshotSchema = z.object({
  version: z.literal(1),
  projectId: z.string(),
  projectPath: z.string().min(1).optional(),
  owner: z.object({ kind: z.enum(['desktop', 'daemon']), label: z.string(), token: z.string().optional() }),
  evaluatedAt: z.number(),
  maxParallelTasks: z.number(),
  inProgressCount: z.number(),
  tasks: z.array(taskSchema)
});

const waitReasonCodes = new Set<string>(QUEUE_WAIT_REASON_CODES);
const retryKinds = new Set<string>(QUEUE_RETRY_KINDS);

function hasKnownCodes(task: z.infer<typeof taskSchema>): task is QueuedTaskDiagnostic {
  return waitReasonCodes.has(task.primary) && task.reasons.every((reason) => waitReasonCodes.has(reason)) &&
    (task.retryKind === undefined || retryKinds.has(task.retryKind));
}

export function getQueueDiagnosticsPath(projectPath: string): string {
  return path.join(path.dirname(getQueueLockPath(projectPath)), QUEUE_DIAGNOSTICS_FILE);
}

export function writeQueueDiagnosticsSnapshot(projectPath: string, snapshot: QueueDiagnosticsSnapshot): void {
  const file = getQueueDiagnosticsPath(projectPath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, JSON.stringify(snapshot));
}

export function readQueueDiagnosticsSnapshot(projectPath: string): QueueDiagnosticsSnapshot | null {
  try {
    const parsed = snapshotSchema.safeParse(JSON.parse(readFileSync(getQueueDiagnosticsPath(projectPath), 'utf-8')));
    if (!parsed.success) return null;
    return { ...parsed.data, tasks: parsed.data.tasks.filter(hasKnownCodes) };
  } catch {
    return null;
  }
}

export function removeQueueDiagnosticsSnapshot(projectPath: string): void {
  try {
    rmSync(getQueueDiagnosticsPath(projectPath), { force: true });
  } catch {
    // Best effort; readers reject the old snapshot when its lock is gone or changed.
  }
}

export function stripOwnerToken(snapshot: QueueDiagnosticsSnapshot): QueueDiagnosticsSnapshot {
  const { kind, label } = snapshot.owner;
  return { ...snapshot, owner: { kind, label } };
}

interface OwnerDiagnosticsOptions {
  projectId: string;
  projectPath: string;
  holder: QueueLockHolder | null;
  snapshot: QueueDiagnosticsSnapshot | null;
  now: number;
  hostname: string;
  isPidAlive: (pid: number) => boolean;
  ownToken?: string;
}

function sameProjectPath(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    // If a path no longer resolves, we can't verify the snapshot belongs here.
    return false;
  }
}

/** Resolve a read-only view without taking the queue lock or running a pass. */
export function evaluateOwnerDiagnostics({
  projectId, projectPath, holder, snapshot, now, hostname, isPidAlive, ownToken
}: OwnerDiagnosticsOptions): { kind: 'own' } | QueueWaitDiagnosticsResult {
  if (!holder) return { state: 'owner_unavailable', projectId, detail: 'no_daemon' };
  if (ownToken !== undefined && holder.token === ownToken) return { kind: 'own' };

  const owner = { kind: holder.kind, label: formatLockHolder(holder) };
  if (isQueueLockHolderStale(holder, { now: () => now, hostname, isPidAlive })) {
    return { state: 'diagnostics_stale', projectId, detail: 'holder_stale', owner };
  }
  if (holder.kind === 'desktop') return { state: 'owner_unavailable', projectId, detail: 'desktop_owner', owner };
  if (!snapshot) return { state: 'owner_unavailable', projectId, detail: 'no_snapshot', owner };
  if (snapshot.projectPath !== undefined && !sameProjectPath(projectPath, snapshot.projectPath)) {
    return { state: 'diagnostics_stale', projectId, detail: 'other_project', owner };
  }
  if (snapshot.owner.token !== holder.token) {
    return { state: 'diagnostics_stale', projectId, detail: 'token_mismatch', owner };
  }

  const age = now - snapshot.evaluatedAt;
  if (age > QUEUE_DIAGNOSTICS_MAX_AGE_MS || age < -MAX_FUTURE_SKEW_MS) {
    return { state: 'diagnostics_stale', projectId, detail: 'too_old', owner, evaluatedAt: snapshot.evaluatedAt };
  }

  return {
    state: 'ok',
    snapshot: stripOwnerToken({
      ...snapshot,
      projectId,
      tasks: snapshot.tasks.map((task) => ({ ...task, projectId }))
    })
  };
}

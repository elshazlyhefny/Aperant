import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { QueueDiagnosticsSnapshot } from '../../../shared/types/task-queue';
import { formatLockHolder, getQueueLockPath, type QueueLockHolder } from '../project-queue-lock';
import {
  evaluateOwnerDiagnostics,
  getQueueDiagnosticsPath,
  QUEUE_DIAGNOSTICS_MAX_AGE_MS,
  readQueueDiagnosticsSnapshot,
  removeQueueDiagnosticsSnapshot,
  writeQueueDiagnosticsSnapshot
} from '../queue-diagnostics-file';

describe('queue diagnostics snapshots', () => {
  const now = Date.UTC(2026, 0, 1);
  const holder: QueueLockHolder = {
    kind: 'daemon', token: 'current-owner', pid: 123, host: 'this-host',
    startedAt: new Date(now).toISOString(), heartbeatAt: new Date(now).toISOString()
  };
  const owner = { kind: holder.kind, label: formatLockHolder(holder) };
  const projectId = 'desktop-project';
  let dir: string;
  let snapshot: QueueDiagnosticsSnapshot;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'queue-diagnostics-'));
    snapshot = {
      version: 1,
      projectId: 'daemon-project',
      projectPath: dir,
      owner: { ...owner, token: holder.token },
      evaluatedAt: now,
      maxParallelTasks: 2,
      inProgressCount: 2,
      tasks: [
        {
          taskId: 'queued-task', projectId: 'daemon-project', primary: 'account_capacity',
          reasons: ['account_capacity', 'parallel_limit'], position: 1,
          retryAt: now + 20_000, retryKind: 'estimated_backoff'
        },
        {
          taskId: 'dependent', projectId: 'daemon-project', primary: 'dependencies',
          reasons: ['dependencies'],
          blockers: [{ taskId: 'prerequisite', title: 'Finish prerequisite', reason: 'not_finished' }]
        }
      ]
    };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeRaw(content: string): void {
    const file = getQueueDiagnosticsPath(dir);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  it('writes, replaces, reads and removes a snapshot beside the queue lock', () => {
    expect(getQueueDiagnosticsPath(dir)).toBe(path.join(path.dirname(getQueueLockPath(dir)), 'queue-diagnostics.json'));
    writeQueueDiagnosticsSnapshot(dir, snapshot);
    expect(readQueueDiagnosticsSnapshot(dir)).toEqual(snapshot);
    const updated = { ...snapshot, evaluatedAt: now + 1000 };
    writeQueueDiagnosticsSnapshot(dir, updated);
    expect(readQueueDiagnosticsSnapshot(dir)).toEqual(updated);
    removeQueueDiagnosticsSnapshot(dir);
    expect(readQueueDiagnosticsSnapshot(dir)).toBeNull();
    expect(() => removeQueueDiagnosticsSnapshot(dir)).not.toThrow();
  });

  it('lets write errors reach the writer but tolerates read and cleanup errors', () => {
    mkdirSync(getQueueDiagnosticsPath(dir), { recursive: true });
    expect(() => writeQueueDiagnosticsSnapshot(dir, snapshot)).toThrow();
    expect(readQueueDiagnosticsSnapshot(dir)).toBeNull();
    expect(() => removeQueueDiagnosticsSnapshot(dir)).not.toThrow();
  });

  it('returns null when there is no snapshot', () => {
    expect(readQueueDiagnosticsSnapshot(dir)).toBeNull();
  });

  it('returns null for corrupt JSON', () => {
    writeRaw('{broken');
    expect(readQueueDiagnosticsSnapshot(dir)).toBeNull();
  });

  it('returns null for versions other than 1', () => {
    writeRaw(JSON.stringify({ ...snapshot, version: 2 }));
    expect(readQueueDiagnosticsSnapshot(dir)).toBeNull();
  });

  it('returns null for malformed snapshot and task shapes', () => {
    for (const invalid of [
      null,
      { ...snapshot, evaluatedAt: String(now) },
      { ...snapshot, owner: { ...owner, token: 123 } },
      { ...snapshot, tasks: {} },
      { ...snapshot, tasks: [{ ...snapshot.tasks[0], reasons: [123] }] },
      { ...snapshot, tasks: [{ ...snapshot.tasks[0], blockers: [{ taskId: 'x' }] }] }
    ]) {
      writeRaw(JSON.stringify(invalid));
      expect(readQueueDiagnosticsSnapshot(dir)).toBeNull();
    }
  });

  it('drops entries with unknown codes and strips undeclared fields from valid entries', () => {
    const [task, dependent] = snapshot.tasks;
    writeRaw(JSON.stringify({
      ...snapshot,
      rawError: 'not a diagnostics field',
      tasks: [
        { ...task, rawError: 'not a task diagnostics field' },
        { ...task, taskId: 'unknown-primary', primary: 'future_code' },
        { ...task, taskId: 'unknown-secondary', reasons: ['account_capacity', 'future_code'] },
        { ...task, taskId: 'unknown-retry', retryKind: 'future_retry' },
        dependent
      ]
    }));
    expect(readQueueDiagnosticsSnapshot(dir)).toEqual(snapshot);
  });

  describe('owner evaluation', () => {
    const evaluate = (overrides: Partial<Parameters<typeof evaluateOwnerDiagnostics>[0]> = {}) =>
      evaluateOwnerDiagnostics({
        projectId, projectPath: dir, holder, snapshot, now, hostname: holder.host,
        isPidAlive: () => true, ...overrides
      });

    it('ignores even a fresh snapshot when there is no lock', () => {
      expect(evaluate({ holder: null })).toEqual({ state: 'owner_unavailable', projectId, detail: 'no_daemon' });
    });

    it('recognizes its own token before probing the holder', () => {
      expect(evaluate({ ownToken: holder.token, isPidAlive: () => false, snapshot: null })).toEqual({ kind: 'own' });
    });

    it('rejects a dead local holder before checking the owner kind', () => {
      const desktop = { ...holder, kind: 'desktop' } as const;
      expect(evaluate({ holder: desktop, isPidAlive: () => false })).toEqual({
        state: 'diagnostics_stale', projectId, detail: 'holder_stale',
        owner: { kind: 'desktop', label: formatLockHolder(desktop) }
      });
    });

    it('rejects a holder with a stale heartbeat even if the process is alive', () => {
      const old = { ...holder, heartbeatAt: new Date(now - QUEUE_DIAGNOSTICS_MAX_AGE_MS - 1).toISOString() };
      expect(evaluate({ holder: old })).toEqual({ state: 'diagnostics_stale', projectId, detail: 'holder_stale', owner });
    });

    it('reports an external desktop owner without using a daemon snapshot', () => {
      const desktop = { ...holder, kind: 'desktop' } as const;
      expect(evaluate({ holder: desktop, ownToken: 'different-owner' })).toEqual({
        state: 'owner_unavailable', projectId, detail: 'desktop_owner',
        owner: { kind: 'desktop', label: formatLockHolder(desktop) }
      });
    });

    it('reports a live daemon with no snapshot', () => {
      expect(evaluate({ snapshot: null })).toEqual({ state: 'owner_unavailable', projectId, detail: 'no_snapshot', owner });
    });

    it('rejects a snapshot from a different project', () => {
      const other = path.join(dir, 'other-project');
      mkdirSync(other);
      expect(evaluate({ projectPath: other })).toEqual({ state: 'diagnostics_stale', projectId, detail: 'other_project', owner });
    });

    it('rejects a snapshot whose project path cannot be resolved', () => {
      expect(evaluate({ snapshot: { ...snapshot, projectPath: path.join(dir, 'gone') } })).toEqual({
        state: 'diagnostics_stale', projectId, detail: 'other_project', owner
      });
    });

    it('rejects a fresh snapshot after the queue lock turns over', () => {
      const newHolder = { ...holder, token: 'new-owner' };
      expect(evaluate({ holder: newHolder })).toEqual({ state: 'diagnostics_stale', projectId, detail: 'token_mismatch', owner });
    });

    it.each([
      ['older than the freshness window', now - QUEUE_DIAGNOSTICS_MAX_AGE_MS - 1],
      ['too far in the future', now + 60_000]
    ])('rejects diagnostics %s', (_, evaluatedAt) => {
      expect(evaluate({ snapshot: { ...snapshot, evaluatedAt } })).toEqual({
        state: 'diagnostics_stale', projectId, detail: 'too_old', owner, evaluatedAt
      });
    });

    it.each([
      ['at the age limit', now - QUEUE_DIAGNOSTICS_MAX_AGE_MS],
      ['slightly in the future', now + 1000]
    ])('accepts diagnostics %s', (_, evaluatedAt) => {
      expect(evaluate({ snapshot: { ...snapshot, evaluatedAt, projectPath: undefined } })).toMatchObject({ state: 'ok' });
    });

    it('realpath-matches aliases, remaps every project id and strips the token without mutating the original', () => {
      const alias = path.join(dir, 'alias');
      symlinkSync(dir, alias, 'junction');
      expect(evaluate({ projectPath: alias })).toEqual({
        state: 'ok',
        snapshot: { ...snapshot, projectId, owner, tasks: snapshot.tasks.map((task) => ({ ...task, projectId })) }
      });
      expect(snapshot.owner.token).toBe(holder.token);
      expect(snapshot.projectId).toBe('daemon-project');
      expect(snapshot.tasks.map((task) => task.projectId)).toEqual(['daemon-project', 'daemon-project']);
    });
  });
});

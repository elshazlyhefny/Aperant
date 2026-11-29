/** zeenha fork: exercise the desktop's read-only queue ownership decisions. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROJECT_SETTINGS } from '../../shared/constants/config';
import type { QueueDiagnosticsSnapshot } from '../../shared/types/task-queue';
import { ensureQueueLock, getHeldQueueLockToken } from '../desktop-queue-lock';
import { projectStore } from '../project-store';
import { resolveQueueWaitDiagnostics } from '../queue-diagnostics-resolver';
import { taskQueueManager } from '../task-queue-manager';
import { acquireProjectQueueLock, readLockHolder, type QueueLockHolder } from '../utils/project-queue-lock';
import { QUEUE_DIAGNOSTICS_MAX_AGE_MS } from '../utils/queue-diagnostics-file';

vi.mock('../desktop-queue-lock', () => ({ ensureQueueLock: vi.fn(), getHeldQueueLockToken: vi.fn() }));
vi.mock('../project-store', () => ({ projectStore: { getProject: vi.fn() } }));
vi.mock('../task-queue-manager', () => ({ taskQueueManager: { getQueueDiagnostics: vi.fn() } }));
vi.mock('../utils/project-queue-lock', async (importOriginal) => ({
  ...await importOriginal<typeof import('../utils/project-queue-lock')>(),
  acquireProjectQueueLock: vi.fn(),
  readLockHolder: vi.fn(),
}));

const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const PROJECT_ID = 'desktop-project';
const PROJECT_PATH = join(tmpdir(), 'diagnostics-project');
const HOSTNAME = 'runner-host';
const holder = (kind: QueueLockHolder['kind'], token: string): QueueLockHolder => ({
  kind, token, host: HOSTNAME, pid: 42,
  startedAt: new Date(NOW).toISOString(), heartbeatAt: new Date(NOW).toISOString(),
});
const snapshot = (owner: QueueDiagnosticsSnapshot['owner'], projectId: string): QueueDiagnosticsSnapshot => ({
  version: 1, projectId, owner, evaluatedAt: NOW, maxParallelTasks: 1, inProgressCount: 1,
  tasks: [{ taskId: 'queued', projectId, primary: 'parallel_limit', reasons: ['parallel_limit'] }],
});

function setup() {
  const daemon = holder('daemon', 'daemon-token');
  const published = snapshot({ kind: 'daemon', token: daemon.token, label: 'daemon' }, 'daemon-project');
  const local = snapshot({ kind: 'desktop', token: 'desktop-token', label: 'desktop app' }, PROJECT_ID);
  const deps = {
    getProject: vi.fn<(projectId: string) => { path: string } | undefined>(() => ({ path: PROJECT_PATH })),
    manager: { getQueueDiagnostics: vi.fn(() => local) },
    readLockHolder: vi.fn<(projectPath: string) => QueueLockHolder | null>(() => daemon),
    readSnapshot: vi.fn<(projectPath: string) => QueueDiagnosticsSnapshot | null>(() => published),
    getOwnToken: vi.fn<(projectPath: string) => string | undefined>(),
    now: () => NOW,
    hostname: () => HOSTNAME,
    isPidAlive: vi.fn(() => true),
  };
  return { deps, daemon, published, local };
}

afterEach(() => {
  vi.resetAllMocks();
});

describe('resolveQueueWaitDiagnostics', () => {
  it.each([null, holder('desktop', 'desktop-token')])('reads local diagnostics for holder %j', (lockHolder) => {
    const { deps, local } = setup();
    deps.readLockHolder.mockReturnValue(lockHolder);
    deps.getOwnToken.mockReturnValue(local.owner.token);

    const result = resolveQueueWaitDiagnostics(PROJECT_ID, deps);
    expect(result).toEqual({ state: 'ok', snapshot: { ...local, owner: { kind: 'desktop', label: 'desktop app' } } });
    expect(deps.manager.getQueueDiagnostics).toHaveBeenCalledExactlyOnceWith(PROJECT_ID, { kind: 'desktop', label: 'desktop app' }, NOW);
    expect(deps.readSnapshot).not.toHaveBeenCalled();
  });

  it('remaps a fresh daemon snapshot and omits its token without evaluating the local queue', () => {
    const { deps, published, daemon } = setup();
    const result = resolveQueueWaitDiagnostics(PROJECT_ID, deps);
    expect(result).toEqual({
      state: 'ok',
      snapshot: {
        ...published, projectId: PROJECT_ID, owner: { kind: 'daemon', label: 'daemon' },
        tasks: published.tasks.map((task) => ({ ...task, projectId: PROJECT_ID })),
      },
    });
    expect(JSON.stringify(result)).not.toContain(daemon.token);
    expect(deps.manager.getQueueDiagnostics).not.toHaveBeenCalled();
  });

  it('rejects the previous daemon snapshot after the holder changes', () => {
    const { deps } = setup();
    deps.readLockHolder.mockReturnValue(holder('daemon', 'current-token'));
    expect(resolveQueueWaitDiagnostics(PROJECT_ID, deps)).toMatchObject({ state: 'diagnostics_stale', detail: 'token_mismatch' });
    expect(deps.manager.getQueueDiagnostics).not.toHaveBeenCalled();
  });

  it('does not trust the outgoing snapshot if the lock changes during the read', () => {
    const { deps, daemon } = setup();
    deps.readLockHolder.mockReturnValueOnce(daemon).mockReturnValue(holder('daemon', 'new-token'));
    expect(resolveQueueWaitDiagnostics(PROJECT_ID, deps)).toMatchObject({ state: 'diagnostics_stale', detail: 'token_mismatch' });
    expect(deps.manager.getQueueDiagnostics).not.toHaveBeenCalled();
  });

  it('reports an unavailable snapshot for a daemon that has not published', () => {
    const { deps } = setup();
    deps.readSnapshot.mockReturnValue(null);
    expect(resolveQueueWaitDiagnostics(PROJECT_ID, deps)).toMatchObject({ state: 'owner_unavailable', detail: 'no_snapshot' });
    expect(deps.manager.getQueueDiagnostics).not.toHaveBeenCalled();
  });

  it('does not evaluate the queue of another desktop process', () => {
    const { deps } = setup();
    deps.readLockHolder.mockReturnValue(holder('desktop', 'another-desktop-token'));
    expect(resolveQueueWaitDiagnostics(PROJECT_ID, deps)).toMatchObject({ state: 'owner_unavailable', detail: 'desktop_owner' });
    expect(deps.manager.getQueueDiagnostics).not.toHaveBeenCalled();
    expect(deps.readSnapshot).not.toHaveBeenCalled();
  });

  it('reports a stale holder even if its snapshot is fresh', () => {
    const { deps } = setup();
    deps.isPidAlive.mockReturnValue(false);
    expect(resolveQueueWaitDiagnostics(PROJECT_ID, deps)).toMatchObject({ state: 'diagnostics_stale', detail: 'holder_stale' });
    expect(deps.manager.getQueueDiagnostics).not.toHaveBeenCalled();
  });

  it('rejects old diagnostics from a current daemon', () => {
    const { deps, published } = setup();
    deps.readSnapshot.mockReturnValue({ ...published, evaluatedAt: NOW - QUEUE_DIAGNOSTICS_MAX_AGE_MS - 1 });
    expect(resolveQueueWaitDiagnostics(PROJECT_ID, deps)).toMatchObject({ state: 'diagnostics_stale', detail: 'too_old' });
    expect(deps.manager.getQueueDiagnostics).not.toHaveBeenCalled();
  });

  it('returns unavailable for a missing project without reading its lock', () => {
    const { deps } = setup();
    deps.getProject.mockReturnValue(undefined);
    expect(resolveQueueWaitDiagnostics(PROJECT_ID, deps)).toMatchObject({ state: 'owner_unavailable', projectId: PROJECT_ID });
    expect(deps.readLockHolder).not.toHaveBeenCalled();
  });

  it('returns unavailable on internal errors without including the error message', () => {
    const { deps } = setup();
    deps.readLockHolder.mockReturnValue(null);
    deps.manager.getQueueDiagnostics.mockImplementation(() => { throw new Error('private error details'); });
    expect(resolveQueueWaitDiagnostics(PROJECT_ID, deps)).toEqual({ state: 'owner_unavailable', projectId: PROJECT_ID, detail: 'no_snapshot' });
  });

  it('uses independent owners per project and rejects a snapshot published to a different path', () => {
    const projectA = mkdtempSync(join(tmpdir(), 'queue-resolver-a-'));
    const projectB = mkdtempSync(join(tmpdir(), 'queue-resolver-b-'));
    try {
      const { deps, daemon, published, local } = setup();
      const own = holder('desktop', 'desktop-token');
      const daemonSnapshot = { ...published, projectPath: projectB };
      deps.getProject.mockImplementation((id) => ({ path: id === PROJECT_ID ? projectA : projectB }));
      deps.getOwnToken.mockImplementation((path) => path === projectA ? own.token : undefined);
      deps.readLockHolder.mockImplementation((path) => path === projectA ? own : daemon);
      deps.readSnapshot.mockImplementation((path) => path === projectB ? daemonSnapshot : null);
      expect(resolveQueueWaitDiagnostics(PROJECT_ID, deps)).toMatchObject({ state: 'ok', snapshot: { projectId: local.projectId, owner: { kind: 'desktop' } } });
      expect(resolveQueueWaitDiagnostics('project-b', deps)).toMatchObject({ state: 'ok', snapshot: { projectId: 'project-b', owner: { kind: 'daemon' } } });
      expect(deps.readSnapshot).toHaveBeenCalledExactlyOnceWith(projectB);

      // Even a matching token is not enough if the snapshot was copied across projects.
      deps.readLockHolder.mockReturnValue(daemon);
      deps.readSnapshot.mockReturnValue(daemonSnapshot);
      expect(resolveQueueWaitDiagnostics(PROJECT_ID, deps)).toMatchObject({ state: 'diagnostics_stale', detail: 'other_project' });
      expect(deps.manager.getQueueDiagnostics).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(projectA, { recursive: true, force: true });
      rmSync(projectB, { recursive: true, force: true });
    }
  });

  it('uses the production readers without trying to acquire an unheld lock', () => {
    const { local } = setup();
    vi.mocked(projectStore.getProject).mockReturnValue({
      id: PROJECT_ID, name: PROJECT_ID, path: PROJECT_PATH, autoBuildPath: '.auto-claude',
      settings: DEFAULT_PROJECT_SETTINGS, createdAt: new Date(NOW), updatedAt: new Date(NOW),
    });
    vi.mocked(readLockHolder).mockReturnValue(null);
    vi.mocked(getHeldQueueLockToken).mockReturnValue(local.owner.token);
    vi.mocked(taskQueueManager.getQueueDiagnostics).mockReturnValue(local);

    expect(resolveQueueWaitDiagnostics(PROJECT_ID)).toMatchObject({ state: 'ok', snapshot: { projectId: PROJECT_ID } });
    expect(readLockHolder).toHaveBeenCalledExactlyOnceWith(PROJECT_PATH);
    expect(ensureQueueLock).not.toHaveBeenCalled();
    expect(acquireProjectQueueLock).not.toHaveBeenCalled();
  });
});

/** zeenha fork: the readiness IPC handler resolves one project, reads settings and never writes. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  projects: new Map<string, unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
      state.handlers.set(channel, fn);
    },
  },
}));

const storeSpies = vi.hoisted(() => ({
  getProject: vi.fn((id: string) => state.projects.get(id)),
  updateProjectSettings: vi.fn(),
}));
vi.mock('../../project-store', () => ({ projectStore: storeSpies }));

const settingsSpies = vi.hoisted(() => ({
  readSettingsFile: vi.fn(),
  writeSettingsFile: vi.fn(),
  updateSettingsFile: vi.fn(),
}));
vi.mock('../../settings-utils', () => settingsSpies);

import { IPC_CHANNELS } from '../../../shared/constants';
import type { IPCResult } from '../../../shared/types';
import type { ReadinessReport } from '../../../shared/types/readiness';
import { registerReadinessHandlers } from '../readiness-handlers';

const API_KEY = 'sk-handler-CANARY-987654';
const BASE_URL = 'https://proxy.example.invalid/CANARY-BASE';

let root: string;

function call(...args: unknown[]): Promise<IPCResult<ReadinessReport>> {
  const fn = state.handlers.get(IPC_CHANNELS.PROJECT_READINESS_CHECK);
  if (!fn) throw new Error('readiness handler not registered');
  return fn({}, ...args) as Promise<IPCResult<ReadinessReport>>;
}

function addProject(id: string, dir: string, settings: Record<string, unknown> = {}) {
  state.projects.set(id, { id, name: id, path: dir, autoBuildPath: '.auto-claude', settings });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.handlers.clear();
  state.projects.clear();
  root = mkdtempSync(path.join(tmpdir(), 'readiness-handler-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.git/no-hooks',
    'commit', '--allow-empty', '-q', '-m', 'init',
  ], { cwd: root });
  settingsSpies.readSettingsFile.mockReturnValue({
    providerAccounts: [{
      id: 'a', provider: 'anthropic', name: 'Work', authType: 'api-key', billingModel: 'pay-per-use',
      apiKey: API_KEY, baseUrl: BASE_URL, createdAt: 0, updatedAt: 0,
    }],
  });
  registerReadinessHandlers();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('project readiness handler', () => {
  it.each([['missing-project'], [42], [undefined], [null]])('fails for an unknown project id (%s)', async (id) => {
    const result = await call(id);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Project not found');
  });

  it('returns a report for the requested project only', async () => {
    const other = mkdtempSync(path.join(tmpdir(), 'readiness-handler-other-'));
    try {
      addProject('p1', root);
      addProject('p2', other);
      const first = await call('p1');
      const second = await call('p2');
      expect(first).toMatchObject({ success: true, data: { projectId: 'p1' } });
      expect(second).toMatchObject({ success: true, data: { projectId: 'p2' } });
      const commit = (r: IPCResult<ReadinessReport>, code: string) => r.data?.checks.find((c) => c.code === code)?.status;
      expect(commit(first, 'git.repository')).toBe('valid');
      expect(commit(second, 'git.repository')).toBe('unavailable');
      expect(storeSpies.getProject).toHaveBeenCalledWith('p1');
      expect(storeSpies.getProject).toHaveBeenCalledWith('p2');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('still succeeds when the settings file is missing', async () => {
    settingsSpies.readSettingsFile.mockReturnValue(undefined);
    addProject('p1', root);
    const result = await call('p1');
    expect(result.success).toBe(true);
    expect(result.data?.checks.find((c) => c.code === 'credentials.spec')).toMatchObject({
      status: 'unavailable', fixAction: { kind: 'app', section: 'accounts' },
    });
  });

  it('still succeeds for a project path that no longer exists', async () => {
    addProject('gone', path.join(root, 'gone'));
    const result = await call('gone');
    expect(result.success).toBe(true);
    expect(result.data?.checks[0]).toMatchObject({ code: 'git.repository', status: 'unavailable' });
  });

  it('reads settings without writing anything', async () => {
    addProject('p1', root);
    await call('p1');
    expect(settingsSpies.readSettingsFile).toHaveBeenCalled();
    expect(settingsSpies.writeSettingsFile).not.toHaveBeenCalled();
    expect(settingsSpies.updateSettingsFile).not.toHaveBeenCalled();
    expect(storeSpies.updateProjectSettings).not.toHaveBeenCalled();
  });

  it('never puts secrets in the payload', async () => {
    addProject('p1', root);
    const payload = JSON.stringify(await call('p1'));
    expect(payload).not.toContain(API_KEY);
    expect(payload).not.toContain(BASE_URL);
    expect(payload).not.toContain('CANARY');
  });

  it('returns an error instead of throwing when the runner fails', async () => {
    settingsSpies.readSettingsFile.mockImplementation(() => { throw new Error('boom'); });
    addProject('p1', root);
    expect(await call('p1')).toEqual({ success: false, error: 'boom' });
  });
});

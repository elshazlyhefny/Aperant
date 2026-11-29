/**
 * zeenha fork: prove the desktop readiness check is strictly read-only. It runs the
 * real IPC handler and runner and fails on any provider request, token refresh,
 * keychain read, worker launch, queue lock, settings write or non-rev-parse process.
 * Modelled on headless/__tests__/preflight-safety.test.ts and cli-imports.test.ts.
 */
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs';
import { get as httpGet, request as httpRequest } from 'node:http';
import { get as httpsGet, request as httpsRequest } from 'node:https';
import { connect, createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  projects: new Map<string, unknown>(),
  settings: undefined as unknown,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
      state.handlers.set(channel, fn);
    },
  },
}));

const storeSpies = vi.hoisted(() => ({
  read: { getProject: vi.fn((id: string) => state.projects.get(id)) },
  write: { updateProjectSettings: vi.fn(), addProject: vi.fn(), removeProject: vi.fn() },
}));
vi.mock('../project-store', () => ({ projectStore: { ...storeSpies.read, ...storeSpies.write } }));

const settingsSpies = vi.hoisted(() => ({
  read: { readSettingsFile: vi.fn(() => state.settings) },
  write: { writeSettingsFile: vi.fn(), updateSettingsFile: vi.fn(), migrateSettingsSecrets: vi.fn() },
}));
vi.mock('../settings-utils', () => ({ ...settingsSpies.read, ...settingsSpies.write }));

const workerSpies = vi.hoisted(() => ({ WorkerBridgeCore: vi.fn(), Worker: vi.fn() }));
vi.mock('../ai/agent/worker-bridge-core', () => ({ WorkerBridgeCore: workerSpies.WorkerBridgeCore }));
vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  return { ...actual, Worker: workerSpies.Worker, default: { ...actual, Worker: workerSpies.Worker } };
});

const authSpies = vi.hoisted(() => ({
  resolver: { resolveAuth: vi.fn(), resolveAuthFromQueue: vi.fn(), refreshOAuthTokenReactive: vi.fn(), hasCredentials: vi.fn() },
  refresh: { ensureValidToken: vi.fn(), reactiveTokenRefresh: vi.fn(), refreshOAuthToken: vi.fn() },
  oauthFetch: { ensureValidOAuthToken: vi.fn() },
  keychain: {
    getCredentials: vi.fn(), getCredentialsFromKeychain: vi.fn(), getFullCredentialsFromKeychain: vi.fn(),
    updateKeychainCredentials: vi.fn(),
  },
  profileManager: { getClaudeProfileManager: vi.fn(), initializeClaudeProfileManager: vi.fn() },
  factory: { createProvider: vi.fn(), detectProviderFromModel: vi.fn() },
}));
vi.mock('../ai/auth/resolver', () => authSpies.resolver);
vi.mock('../claude-profile/token-refresh', () => authSpies.refresh);
vi.mock('../ai/providers/oauth-fetch', () => authSpies.oauthFetch);
vi.mock('../claude-profile/credential-utils', () => authSpies.keychain);
vi.mock('../claude-profile-manager', () => authSpies.profileManager);
vi.mock('../ai/providers/factory', () => authSpies.factory);

const lockSpies = vi.hoisted(() => ({ acquireProjectQueueLock: vi.fn() }));
vi.mock('../utils/project-queue-lock', async (importOriginal) => ({
  ...await importOriginal<typeof import('../utils/project-queue-lock')>(),
  acquireProjectQueueLock: lockSpies.acquireProjectQueueLock,
}));

const blockNetwork = vi.hoisted(() => () => { throw new Error('Unexpected network call in readiness'); });
vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>();
  const spies = { request: vi.fn(blockNetwork), get: vi.fn(blockNetwork) };
  return { ...actual, ...spies, default: { ...actual, ...spies } };
});
vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>();
  const spies = { request: vi.fn(blockNetwork), get: vi.fn(blockNetwork) };
  return { ...actual, ...spies, default: { ...actual, ...spies } };
});
vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  const spies = { connect: vi.fn(blockNetwork), createConnection: vi.fn(blockNetwork) };
  return { ...actual, ...spies, default: { ...actual, ...spies } };
});

// Fail closed on any process other than `git rev-parse`, even if the caller catches the error.
const childProcessSpies = vi.hoisted(() => ({
  calls: [] as unknown[][],
  wrap: (actual: typeof import('node:child_process')) => {
    function observe<T extends (...args: never[]) => unknown>(fn: T) {
      return (...args: Parameters<T>) => {
        childProcessSpies.calls.push(args.slice(0, 2));
        const [command, argv] = args;
        if (command !== 'git' || !Array.isArray(argv) || argv[0] !== 'rev-parse') {
          throw new Error('Unexpected subprocess in readiness');
        }
        return fn(...args);
      };
    }
    const spies = {
      execFileSync: observe(actual.execFileSync), execFile: observe(actual.execFile),
      spawn: observe(actual.spawn), spawnSync: observe(actual.spawnSync), exec: observe(actual.exec),
      execSync: observe(actual.execSync),
    };
    return { ...actual, ...spies, default: { ...actual, ...spies } };
  },
}));
vi.mock('node:child_process', async (importOriginal) =>
  childProcessSpies.wrap(await importOriginal<typeof import('node:child_process')>()));
vi.mock('child_process', async (importOriginal) =>
  childProcessSpies.wrap(await importOriginal<typeof import('node:child_process')>()));

import { IPC_CHANNELS } from '../../shared/constants';
import type { IPCResult } from '../../shared/types';
import type { ReadinessReport } from '../../shared/types/readiness';
import { registerReadinessHandlers } from '../ipc-handlers/readiness-handlers';
import { runProjectReadiness } from '../project-readiness';
import { getQueueLockPath } from '../utils/project-queue-lock';

const API_KEY = 'sk-safety-CANARY-111111';
const BASE_URL = 'https://proxy.example.invalid/CANARY-BASE-URL';

function snapshot(root: string) {
  function walk(dir: string): unknown[] {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return entries.flatMap((dirent) => {
      const file = path.join(dir, dirent.name);
      const relative = path.relative(root, file);
      if (dirent.isFile()) {
        // Stat and hash through one descriptor, so both describe the same file.
        const fd = openSync(file, 'r');
        try {
          const stat = fstatSync(fd);
          const sha1 = createHash('sha1').update(readFileSync(fd)).digest('hex');
          return [{ path: relative, type: 'file', size: stat.size, mtimeMs: stat.mtimeMs, sha1 }];
        } finally {
          closeSync(fd);
        }
      }
      const stat = lstatSync(file);
      const type = dirent.isDirectory() ? 'directory' : 'other';
      const entry = { path: relative, type, size: stat.size, mtimeMs: stat.mtimeMs, sha1: null };
      return dirent.isDirectory() ? [entry, ...walk(file)] : [entry];
    });
  }
  return walk(root);
}

let root: string;

beforeEach(async () => {
  vi.clearAllMocks();
  childProcessSpies.calls.length = 0;
  state.handlers.clear();
  state.projects.clear();
  root = mkdtempSync(path.join(tmpdir(), 'readiness-safety-'));
  const git = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  git.execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  git.execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    // No detached auto-maintenance, which could write into .git after the "before" snapshot.
    '-c', 'core.hooksPath=.git/no-hooks', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
    'commit', '-q', '--allow-empty', '-m', 'Initial fixture commit',
  ], { cwd: root });
  writeFileSync(path.join(root, '.aperant.json'), JSON.stringify({ baseBranch: 'main' }));
  state.settings = {
    providerAccounts: [
      {
        id: 'api', provider: 'anthropic', name: 'Work', authType: 'api-key', billingModel: 'pay-per-use',
        apiKey: API_KEY, baseUrl: BASE_URL, createdAt: 0, updatedAt: 0,
      },
      {
        id: 'claude', provider: 'anthropic', name: 'Claude', authType: 'oauth', billingModel: 'subscription',
        claudeProfileId: 'fixture-profile', createdAt: 0, updatedAt: 0,
      },
      { id: 'codex', provider: 'openai', name: 'Codex', authType: 'oauth', billingModel: 'subscription', createdAt: 0, updatedAt: 0 },
    ],
    defaultTaskAgent: {
      mode: 'both',
      phases: {
        spec: { provider: 'anthropic', modelId: 'm', thinkingLevel: 'medium' },
        planning: { provider: 'anthropic', modelId: 'm', thinkingLevel: 'medium' },
        coding: { provider: 'openai', modelId: 'm', thinkingLevel: 'medium' },
        qa: { provider: 'anthropic', modelId: 'm', thinkingLevel: 'medium' },
      },
    },
  };
  state.projects.set('fixture', {
    id: 'fixture', name: 'Fixture', path: root, autoBuildPath: '.auto-claude',
    settings: { bashSandbox: 'home-hidden', mainBranch: 'main' },
  });
  registerReadinessHandlers();
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function assertNoSideEffects(before: unknown[], fetch: ReturnType<typeof vi.spyOn>) {
  for (const spies of [
    workerSpies, ...Object.values(authSpies), lockSpies, settingsSpies.write, storeSpies.write,
  ]) {
    for (const [name, spy] of Object.entries(spies)) expect(spy, name).not.toHaveBeenCalled();
  }
  for (const spy of [fetch, httpGet, httpRequest, httpsGet, httpsRequest, connect, createConnection]) {
    expect(spy).not.toHaveBeenCalled();
  }
  expect(childProcessSpies.calls.length).toBeGreaterThan(0);
  for (const [command, args] of childProcessSpies.calls) {
    expect(command).toBe('git');
    expect(Array.isArray(args) && args[0]).toBe('rev-parse');
  }
  expect(existsSync(path.join(root, '.auto-claude', 'worktrees'))).toBe(false);
  expect(existsSync(getQueueLockPath(root))).toBe(false);
  expect(snapshot(root)).toEqual(before);
}

describe('project readiness safety', () => {
  it('has no side effects or secret leaks through the real IPC handler', async () => {
    const before = snapshot(root);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(blockNetwork);
    const handler = state.handlers.get(IPC_CHANNELS.PROJECT_READINESS_CHECK);
    if (!handler) throw new Error('readiness handler not registered');
    const result = await handler({}, 'fixture') as IPCResult<ReadinessReport>;

    expect(result.success).toBe(true);
    expect(result.data?.projectId).toBe('fixture');
    expect(settingsSpies.read.readSettingsFile).toHaveBeenCalled();
    const find = (code: string) => result.data?.checks.find((check) => check.code === code);
    expect(find('git.base_ref')).toMatchObject({ status: 'valid', params: { ref: 'main' } });
    expect(find('credentials.spec')).toMatchObject({ status: 'valid' });
    expect(find('credentials.coding')).toMatchObject({ status: 'unverified', params: { provider: 'openai' } });
    expect(find('credentials.remote')).toMatchObject({ status: 'unverified' });
    assertNoSideEffects(before, fetch);

    const json = JSON.stringify(result);
    expect(json).not.toContain(API_KEY);
    expect(json).not.toContain(BASE_URL);
    expect(json).not.toContain('CANARY');
  });

  it('has no side effects on the unavailable-sandbox path', () => {
    const before = snapshot(root);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(blockNetwork);
    const report = runProjectReadiness({
      project: state.projects.get('fixture') as Parameters<typeof runProjectReadiness>[0]['project'],
      settings: state.settings as Parameters<typeof runProjectReadiness>[0]['settings'],
      findTool: () => null,
      platformName: 'linux',
    });
    expect(report.checks.find((check) => check.code === 'sandbox.mode')).toMatchObject({
      status: 'unavailable', blocking: true, fixAction: { kind: 'project', section: 'security' },
    });
    assertNoSideEffects(before, fetch);
    expect(JSON.stringify(report)).not.toContain(API_KEY);
  });
});

// Static import graph, same technique as headless/__tests__/cli-imports.test.ts.
const SRC_ROOT = path.resolve(__dirname, '../..');
const ENTRY = path.join(SRC_ROOT, 'main/project-readiness.ts');
const STATIC_IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^;'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g;

function resolveLocal(fromFile: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith('.')) base = path.resolve(path.dirname(fromFile), specifier);
  else if (specifier.startsWith('@main/')) base = path.join(SRC_ROOT, 'main', specifier.slice('@main/'.length));
  else if (specifier.startsWith('@shared/')) base = path.join(SRC_ROOT, 'shared', specifier.slice('@shared/'.length));
  else return null;
  const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), base.replace(/\.js$/, '.ts')];
  return candidates.find((file) => existsSync(file) && statSync(file).isFile()) ?? null;
}

function collectReachable(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>([entry]);
  const packages = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    for (const match of readFileSync(file, 'utf8').matchAll(STATIC_IMPORT)) {
      const target = resolveLocal(file, match[1]);
      if (!target) {
        packages.add(match[1]);
      } else if (!files.has(target)) {
        files.add(target);
        queue.push(target);
      }
    }
  }
  return { files, packages };
}

describe('project readiness import graph', () => {
  const { files, packages } = collectReachable(ENTRY);

  it.each([
    'main/ai/auth/resolver.ts',
    'main/ai/agent/phase-connection.ts',
    'main/claude-profile-manager.ts',
    'main/claude-profile/credential-utils.ts',
    'main/claude-profile/token-refresh.ts',
    'main/ai/providers/factory.ts',
    'main/ai/providers/oauth-fetch.ts',
    'main/ai/agent/worker-bridge-core.ts',
    'main/headless/config.ts',
    'main/headless/preflight.ts',
    'main/headless/preflight-credentials.ts',
    'main/base-branch.ts',
    'main/cli-tool-manager.ts',
    'main/settings-utils.ts',
    'main/project-store.ts',
  ])('cannot reach %s', (rel) => {
    expect(files.has(path.join(SRC_ROOT, rel)), `${rel} must not be reachable`).toBe(false);
  });

  it('reuses the shared headless probes', () => {
    expect(files.has(path.join(SRC_ROOT, 'main/headless/git-probe.ts'))).toBe(true);
    expect(files.has(path.join(SRC_ROOT, 'main/headless/credential-inspection.ts'))).toBe(true);
  });

  it('never statically imports electron, electron-log, Sentry or a provider SDK', () => {
    const forbidden = [...packages].filter((name) =>
      /^(electron($|-log($|\/))|@sentry\/|@ai-sdk\/|@anthropic-ai\/|ai$)/.test(name));
    expect(forbidden).toEqual([]);
  });
});

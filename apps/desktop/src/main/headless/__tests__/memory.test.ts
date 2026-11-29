/** zeenha fork: verify that headless memory uses its own database and diagnostics. */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentExecutorConfig } from '../../ai/agent/types';
import { closeMemoryClient } from '../../ai/memory/db';
import {
  getMemoryRetrievalDiagnostics,
  getMemoryService,
  resetMemoryService,
} from '../../ipc-handlers/context/memory-service-factory';
import { closeHeadlessMemoryDatabases, createHeadlessMemory, getHeadlessMemoryDiagnostics } from '../memory';

let root: string;
let projectPath: string;
let userData: string;
let dbPath: string;

vi.mock('electron', () => ({ app: { getPath: () => userData } }));
vi.mock('../../settings-utils', () => ({ readSettingsFile: () => undefined }));

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'headless-memory-')));
  projectPath = path.join(root, 'project');
  userData = path.join(root, 'userData');
  dbPath = path.join(projectPath, '.auto-claude', 'memory.db');
  mkdirSync(projectPath);
  mkdirSync(userData);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Ollama is offline at http://localhost:11434')));
});

afterEach(async () => {
  await closeHeadlessMemoryDatabases();
  resetMemoryService();
  await closeMemoryClient();
  vi.unstubAllGlobals();
  // As in run-task.integration.test.ts, let libSQL statement finalizers release
  // file handles before deleting the fixture (required on Windows).
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  gc();
  await new Promise((resolve) => setTimeout(resolve, 50));
  gc();
  rmSync(root, { recursive: true, force: true });
});

async function initializeHeadlessMemory(log: (message: string) => void): Promise<void> {
  const memory = createHeadlessMemory({ projectPath, log, warn: vi.fn() });
  const started = memory.startMemory({
    taskId: '001-demo',
    processType: 'task-execution',
    session: {
      agentType: 'build_orchestrator',
      systemPrompt: '',
      initialMessages: [],
      maxSteps: 1,
      provider: 'anthropic',
      modelId: 'unused-fixture-model',
      projectDir: projectPath,
      specDir: projectPath,
      toolContext: { cwd: projectPath, projectDir: projectPath, specDir: projectPath },
    },
  } satisfies AgentExecutorConfig);
  if (!started) throw new Error('Expected a headless memory handler');
  try {
    await started.handler.finalize('partial');
  } finally {
    started.port.close();
  }
}

describe('headless memory diagnostics', () => {
  it('keeps the desktop and headless stores and diagnostics independent', async () => {
    const desktopDbPath = path.join(userData, 'memory.db');
    const keyword = { mode: 'keyword', provider: 'none', reason: 'ollama_unreachable' };
    const log = vi.fn();
    expect(getHeadlessMemoryDiagnostics(dbPath)).toEqual({ mode: 'not_detected' });
    expect(existsSync(dbPath)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();

    await initializeHeadlessMemory(log);
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(desktopDbPath)).toBe(false);
    expect(getHeadlessMemoryDiagnostics(dbPath)).toEqual(keyword);
    expect(getMemoryRetrievalDiagnostics()).toBeNull();
    expect(log.mock.calls).toEqual([['memory: retrieval mode keyword (reason: ollama_unreachable)']]);

    await closeHeadlessMemoryDatabases();
    await getMemoryService();
    expect(existsSync(desktopDbPath)).toBe(true);
    expect(getMemoryRetrievalDiagnostics()).toEqual(keyword);
    expect(getHeadlessMemoryDiagnostics(dbPath)).toEqual({ mode: 'not_detected' });

    log.mockClear();
    await initializeHeadlessMemory(log);
    expect(log.mock.calls).toEqual([['memory: retrieval mode keyword (reason: ollama_unreachable)']]);
  });

  it('initializes memory even when the diagnostic logger throws', async () => {
    const log = vi.fn(() => { throw new Error('output unavailable'); });
    await initializeHeadlessMemory(log);
    expect(log).toHaveBeenCalledOnce();
    expect(getHeadlessMemoryDiagnostics(dbPath).mode).toBe('keyword');
  });
});

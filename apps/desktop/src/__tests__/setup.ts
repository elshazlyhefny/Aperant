/**
 * Test setup file for Vitest
 */
import { vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, existsSync } from 'fs';
import path from 'path';
import { inspect } from 'util';

// zeenha fork: app-logger loads electron-log and electron, and electron's entry
// point throws when its binary was not downloaded, as on CI. Tests that exercise
// the logger itself call vi.unmock on it.
vi.mock('../main/app-logger', () => {
  const appLog = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    log: vi.fn(),
  };
  return {
    appLog,
    logger: appLog,
    getSystemInfo: vi.fn(() => ({})),
    getLogsPath: vi.fn(() => ''),
    getRecentLogs: vi.fn(() => []),
    getRecentErrors: vi.fn(() => []),
    listLogFiles: vi.fn(() => []),
    generateDebugReport: vi.fn(() => ''),
    setupErrorLogging: vi.fn(),
  };
});

// zeenha fork: Testing Library's findBy*/waitFor give up after 1s by default,
// separately from testTimeout. On a machine shared with other task worktrees'
// suites, a cold modal render took longer than that, so findByText failed in a
// different jsdom file on each loaded run. 5s keeps a missing element failing
// well inside the 20s testTimeout. Only jsdom files load the DOM library.
if (typeof document !== 'undefined') {
  const { configure } = await import('@testing-library/dom');
  configure({ asyncUtilTimeout: 5_000 });
}

// Mock localStorage for tests that need it
const localStorageMock = (() => {
  let store: Record<string, string> = {};

  return {
    getItem: vi.fn((key: string) => store[key] || null),
    setItem: vi.fn((key: string, value: string) => {
      store[key] = value;
    }),
    removeItem: vi.fn((key: string) => {
      delete store[key];
    }),
    clear: vi.fn(() => {
      store = {};
    })
  };
})();

// Make localStorage available globally
Object.defineProperty(global, 'localStorage', {
  value: localStorageMock
});

// zeenha fork: Testing Library's findBy*/waitFor give up after 1s by default.
// On a loaded machine (the verify gate runs while other task worktrees build)
// a first jsdom render with Radix dialogs and chained mocked IPC loads took
// longer than that, so async queries failed at random. Give them 5s, inside
// the 30s test timeout in vitest.config.ts. Only DOM test files load
// Testing Library, so node-environment tests do not pay for the import.
if (typeof document !== 'undefined') {
  const { configure } = await import('@testing-library/dom');
  configure({ asyncUtilTimeout: 5000 });
}

// Mock scrollIntoView for Radix Select in jsdom
if (typeof HTMLElement !== 'undefined' && !HTMLElement.prototype.scrollIntoView) {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    value: vi.fn(),
    writable: true
  });
}

// Mock requestAnimationFrame/cancelAnimationFrame for jsdom
// Required by useXterm.ts which uses requestAnimationFrame for initial fit
if (typeof global.requestAnimationFrame === 'undefined') {
  global.requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
    return setTimeout(() => callback(Date.now()), 0) as unknown as number;
  });
  global.cancelAnimationFrame = vi.fn((id: number) => {
    clearTimeout(id);
  });
}

// Test data directory for isolated file operations
export const TEST_DATA_DIR = '/tmp/auto-claude-ui-tests';

// Create fresh test directory before each test
beforeEach(() => {
  // Clear localStorage
  localStorageMock.clear();

  // Use a unique subdirectory per test to avoid race conditions in parallel tests
  const testId = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const _testDir = path.join(TEST_DATA_DIR, testId);

  try {
    if (existsSync(TEST_DATA_DIR)) {
      rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    }
  } catch {
    // Ignore errors if directory is in use by another parallel test
    // Each test uses unique subdirectory anyway
  }

  try {
    mkdirSync(TEST_DATA_DIR, { recursive: true });
    mkdirSync(path.join(TEST_DATA_DIR, 'store'), { recursive: true });
  } catch {
    // Ignore errors if directory already exists from another parallel test
  }
});

// Clean up test directory after each test
afterEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
});

// Mock window.electronAPI for renderer tests
if (typeof window !== 'undefined') {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    addProject: vi.fn(),
    removeProject: vi.fn(),
    getProjects: vi.fn(),
    updateProjectSettings: vi.fn(),
    getTasks: vi.fn(),
    createTask: vi.fn(),
    startTask: vi.fn(),
    stopTask: vi.fn(),
    submitReview: vi.fn(),
    onTaskProgress: vi.fn(() => vi.fn()),
    onTaskError: vi.fn(() => vi.fn()),
    onTaskLog: vi.fn(() => vi.fn()),
    onTaskStatusChange: vi.fn(() => vi.fn()),
    getTaskQueueState: vi.fn(),
    onTaskQueueStateChange: vi.fn(() => vi.fn()),
    getSettings: vi.fn(),
    saveSettings: vi.fn(),
    sendTestWebhook: vi.fn(),
    selectDirectory: vi.fn(),
    getAppVersion: vi.fn(),
    // Tab state persistence (IPC-based)
    getTabState: vi.fn().mockResolvedValue({
      success: true,
      data: { openProjectIds: [], activeProjectId: null, tabOrder: [] }
    }),
    saveTabState: vi.fn().mockResolvedValue({ success: true }),
    // Profile-related API methods (API Profile feature)
    getAPIProfiles: vi.fn(),
    saveAPIProfile: vi.fn(),
    updateAPIProfile: vi.fn(),
    deleteAPIProfile: vi.fn(),
    setActiveAPIProfile: vi.fn(),
    testConnection: vi.fn()
  };
}

// Suppress console errors in tests unless explicitly testing error scenarios
const originalConsoleError = console.error;
console.error = (...args: unknown[]) => {
  // Allow certain error messages through for debugging
  const message = args[0]?.toString() || '';
  if (message.includes('[TEST]')) {
    // Sanitize args to prevent log injection from control characters
    const sanitized = args.map(a =>
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Intentionally matching control chars for sanitization
      (typeof a === 'string' ? a : inspect(a)).replace(/[\x00-\x1f]/g, '').replace(/\n|\r/g, '')
    );
    originalConsoleError(...sanitized);
  }
};

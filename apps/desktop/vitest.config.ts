import { defineConfig } from 'vitest/config';
import { resolve } from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/**/*.spec.ts', 'src/**/*.spec.tsx'],
    exclude: ['node_modules', 'dist', 'out'],
    // zeenha fork: the 5s default is too tight on a machine shared with other
    // task worktrees running their own suites. Tests that cold-import a large
    // module graph inside the test (e.g. project-store after vi.resetModules)
    // or render a heavy component timed out in different files on each loaded
    // run, so the verify gate failed with no code fault. 20s matches the
    // per-file budget TaskEditDialog-dismissal.test.tsx already uses; a real
    // hang still fails.
    testTimeout: 20_000,
    // zeenha fork: setup/teardown hooks hit the same cold-import slowdown.
    hookTimeout: 20_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'json-summary'],
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/**/*.spec.ts', 'src/**/*.spec.tsx', 'src/**/*.d.ts'],
      thresholds: {
        lines: 22,
        branches: 17,
        functions: 19,
        statements: 22
      }
    },
    // Mock Electron modules for unit tests
    alias: {
      electron: resolve(__dirname, 'src/__mocks__/electron.ts'),
      '@sentry/electron/main': resolve(__dirname, 'src/__mocks__/sentry-electron-main.ts'),
      '@sentry/electron/renderer': resolve(__dirname, 'src/__mocks__/sentry-electron-renderer.ts')
    },
    // zeenha fork: per-run temp dir, removed at the end of the run (see the file).
    globalSetup: ['src/__tests__/global-tmpdir.ts'],
    // Setup files for test environment
    setupFiles: ['src/__tests__/setup.ts']
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
      '@main': resolve(__dirname, 'src/main'),
      '@renderer': resolve(__dirname, 'src/renderer'),
      '@shared': resolve(__dirname, 'src/shared')
    }
  }
});

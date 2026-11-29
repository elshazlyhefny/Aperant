import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const scriptsDir = path.resolve(__dirname, '../../scripts');
const postinstallPath = path.join(scriptsDir, 'postinstall.cjs');
const https: typeof import('node:https') = require('node:https');
const http: typeof import('node:http') = require('node:http');
const childProcess: typeof import('node:child_process') = require('node:child_process');

const repoDir = 'fake-repo';
const desktopDir = path.join(repoDir, 'apps', 'desktop');
const packageDir = path.join(repoDir, 'node_modules', '@lydell', 'platform-package');

function makeDeps({
  platform,
  arch = 'x64',
  resolvedDir = null,
  files = [],
}: {
  platform: string;
  arch?: string;
  resolvedDir?: string | null;
  files?: string[];
}) {
  const existingFiles = new Set(files);
  return {
    platform,
    arch,
    desktopDir,
    fs: { existsSync: (file: string) => existingFiles.has(file) },
    resolvePackageDir: vi.fn(() => resolvedDir),
    runElectronRebuild: vi.fn().mockResolvedValue({ success: true }),
    log: vi.fn(),
    error: vi.fn(),
  };
}

type Deps = ReturnType<typeof makeDeps>;
interface Postinstall {
  main(deps: Deps): Promise<number>;
  checkPlatformPackage(deps: Deps): {
    ok: boolean;
    packageName: string;
    packageDir: string | null;
    missing: 'package' | 'binary' | null;
  };
  getPlatformPackageName(platform: string, arch: string): string;
}

function loadPostinstall(): Postinstall {
  return require(postinstallPath);
}

function blockSideEffects() {
  const blockNetwork = () => {
    throw new Error('network access attempted in postinstall test');
  };
  return [
    vi.spyOn(https, 'get').mockImplementation(blockNetwork),
    vi.spyOn(https, 'request').mockImplementation(blockNetwork),
    vi.spyOn(http, 'get').mockImplementation(blockNetwork),
    vi.spyOn(http, 'request').mockImplementation(blockNetwork),
    vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
      throw new Error('real rebuild attempted in postinstall test');
    }),
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called in postinstall test');
    }),
  ];
}

let sideEffectSpies: ReturnType<typeof blockSideEffects>;

beforeEach(() => {
  sideEffectSpies = blockSideEffects();
  // Evaluate the CJS module with the current spies, not a previous test's exports.
  delete require.cache[postinstallPath];
});

afterEach(() => {
  try {
    for (const spy of sideEffectSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  } finally {
    delete require.cache[postinstallPath];
    vi.restoreAllMocks();
  }
});

describe('postinstall', () => {
  it('does not start the install when required', () => {
    const log = vi.spyOn(console, 'log').mockReturnValue(undefined);

    expect(loadPostinstall().main).toBeTypeOf('function');
    expect(log).not.toHaveBeenCalled();
  });

  it('names the platform package using the OS and architecture', () => {
    expect(loadPostinstall().getPlatformPackageName('win32', 'x64')).toBe('@lydell/node-pty-win32-x64');
  });

  it.each([
    { scenario: 'the package is not installed', files: [] },
    {
      scenario: 'only legacy binaries exist',
      files: [
        path.join(desktopDir, 'node_modules', 'node-pty', 'build', 'Release', 'conpty.node'),
        path.join(repoDir, 'node_modules', 'node-pty', 'build', 'Release', 'conpty.node'),
      ],
    },
  ])('fails without rebuilding on Windows when $scenario', async ({ files }) => {
    const deps = makeDeps({ platform: 'win32', files });

    await expect(loadPostinstall().main(deps)).resolves.toBe(1);
    expect(deps.runElectronRebuild).not.toHaveBeenCalled();
    const stderr = deps.error.mock.calls.flat().join('\n');
    expect(stderr).toContain('@lydell/node-pty-win32-x64');
    expect(stderr).toContain('npm ci');
    expect(stderr).toContain('optional');
    expect(stderr).not.toContain('releases');
  });

  it('rejects an installed Windows package without conpty.node', async () => {
    const postinstall = loadPostinstall();
    const deps = makeDeps({
      platform: 'win32',
      resolvedDir: packageDir,
      files: [path.join(packageDir, 'pty.node')],
    });

    expect(postinstall.checkPlatformPackage(deps)).toEqual({
      ok: false,
      packageName: '@lydell/node-pty-win32-x64',
      packageDir,
      missing: 'binary',
    });
    await expect(postinstall.main(deps)).resolves.toBe(1);
    expect(deps.runElectronRebuild).not.toHaveBeenCalled();
  });

  it('uses the locked Windows arm64 prebuilt without rebuilding', async () => {
    const deps = makeDeps({
      platform: 'win32',
      arch: 'arm64',
      resolvedDir: packageDir,
      files: [path.join(packageDir, 'conpty.node')],
    });

    await expect(loadPostinstall().main(deps)).resolves.toBe(0);
    expect(deps.resolvePackageDir).toHaveBeenCalledWith('@lydell/node-pty-win32-arm64', desktopDir);
    expect(deps.runElectronRebuild).not.toHaveBeenCalled();
  });

  it('rebuilds on Linux when the platform package is missing', async () => {
    const deps = makeDeps({ platform: 'linux' });

    await expect(loadPostinstall().main(deps)).resolves.toBe(0);
    expect(deps.runElectronRebuild).toHaveBeenCalledTimes(1);
  });

  it('reports build tool hints when the macOS rebuild fails', async () => {
    const deps = makeDeps({ platform: 'darwin' });
    deps.runElectronRebuild.mockRejectedValue(new Error('rebuild failed'));

    await expect(loadPostinstall().main(deps)).resolves.toBe(1);
    const stderr = deps.error.mock.calls.flat().join('\n');
    expect(stderr).toContain('rebuild failed');
    expect(stderr).toContain('xcode-select --install');
    expect(stderr).toContain('build-essential');
  });

  it('skips the Linux rebuild when pty.node is installed', async () => {
    const deps = makeDeps({
      platform: 'linux',
      resolvedDir: packageDir,
      files: [path.join(packageDir, 'pty.node')],
    });

    await expect(loadPostinstall().main(deps)).resolves.toBe(0);
    expect(deps.runElectronRebuild).not.toHaveBeenCalled();
  });

  // zeenha fork: Guard the locked-package flow against a return to release-asset downloads.
  it('has no legacy downloader, publisher workflow, or HTTP imports', () => {
    expect(fs.existsSync(path.join(scriptsDir, 'download-prebuilds.cjs'))).toBe(false);
    expect(fs.existsSync(path.resolve(__dirname, '../../../../.github/workflows/build-prebuilds.yml'))).toBe(false);

    const source = fs.readFileSync(postinstallPath, 'utf8');
    expect(source).not.toContain('download-prebuilds');
    expect(source).not.toContain('api.github.com');
    expect(source).not.toContain('releases/latest');
    expect(source).not.toMatch(/require\(\s*['"](node:)?https?['"]\s*\)/);
  });
});

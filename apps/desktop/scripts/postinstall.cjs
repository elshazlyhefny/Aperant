#!/usr/bin/env node
/**
 * Post-install script for Auto Claude UI.
 *
 * Native terminal binaries come from the lockfile-verified optional npm package
 * @lydell/node-pty-<platform>-<arch>.
 * On Windows, check for the installed binary and fail with recovery steps if it
 * is missing; there is no download or compile fallback.
 * On macOS/Linux, run electron-rebuild if the package or binary is missing.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function defaultDeps() {
  return {
    platform: os.platform(),
    arch: os.arch(),
    fs,
    desktopDir: path.join(__dirname, '..'),
    resolvePackageDir,
    runElectronRebuild,
    log: (...args) => console.log(...args),
    error: (...args) => console.error(...args),
  };
}

function resolvePackageDir(packageName, fromDir) {
  try {
    return path.dirname(require.resolve(`${packageName}/package.json`, { paths: [fromDir] }));
  } catch {
    return null;
  }
}

function getPlatformPackageName(platform, arch) {
  return `@lydell/node-pty-${platform}-${arch}`;
}

function checkPlatformPackage(overrides) {
  const deps = { ...defaultDeps(), ...overrides };
  const packageName = getPlatformPackageName(deps.platform, deps.arch);
  // zeenha fork: Check only the lockfile-verified npm platform package, not legacy build artifacts.
  const packageDir = deps.resolvePackageDir(packageName, deps.desktopDir);
  if (!packageDir) {
    return { ok: false, packageName, packageDir: null, missing: 'package' };
  }

  const binary = deps.platform === 'win32' ? 'conpty.node' : 'pty.node';
  const ok = deps.fs.existsSync(path.join(packageDir, binary));
  return { ok, packageName, packageDir, missing: ok ? null : 'binary' };
}

function buildWindowsRecoveryHelp(packageName, arch) {
  return `
[postinstall] Could not find the Windows terminal binary for ${packageName}.
This optional npm package is installed from the lockfile with integrity checks.

Possible causes:
  - Optional dependencies were omitted (--omit=optional or --no-optional).
    Check your npm configuration with: npm config get omit
  - node_modules was copied from another OS or architecture (including WSL or Docker).
  - The install was interrupted or corrupted.
  - An unsupported Windows architecture was used (detected: ${arch};
    only x64 and arm64 packages are published).

Delete node_modules at the repository root and apps/desktop/node_modules, then
run a clean npm ci from the repository root without omitting optional dependencies.
Do not copy node_modules from another OS or architecture.

As a last resort for other native modules, install Visual Studio Build Tools:
  https://visualstudio.microsoft.com/visual-cpp-build-tools/
Select the "Desktop development with C++" workload and add the
"MSVC v143 - VS 2022 C++ x64/x86 Spectre-mitigated libs" component.
Then run npm run rebuild from apps/desktop. This rebuilds only installed,
lockfile-verified native modules and cannot replace a missing @lydell platform
package.
`;
}

function getElectronVersion(overrides) {
  const deps = { ...defaultDeps(), ...overrides };
  const pkgPath = path.join(deps.desktopDir, 'package.json');
  const pkg = JSON.parse(deps.fs.readFileSync(pkgPath, 'utf8'));
  const electronVersion = pkg.devDependencies?.electron || pkg.dependencies?.electron;
  if (!electronVersion) {
    return null;
  }
  // Strip leading ^ or ~ from version
  return electronVersion.replace(/^[~^]/, '');
}

function runElectronRebuild(overrides) {
  const deps = { ...defaultDeps(), ...overrides };
  return new Promise((resolve, reject) => {
    const isWindows = deps.platform === 'win32';
    const npx = isWindows ? 'npx.cmd' : 'npx';
    const electronVersion = getElectronVersion(deps);
    const args = ['electron-rebuild'];

    // Explicitly pass electron version if detected
    if (electronVersion) {
      args.push('-v', electronVersion);
      deps.log(`[postinstall] Using Electron version: ${electronVersion}`);
    }

    const child = spawn(npx, args, {
      stdio: 'inherit',
      shell: isWindows,
      cwd: deps.desktopDir,
    });

    child.on('close', (code) => {
      if (code === 0) {
        resolve({ success: true });
      } else {
        reject(new Error(`electron-rebuild exited with code ${code}`));
      }
    });

    child.on('error', reject);
  });
}

async function main(overrides) {
  const deps = { ...defaultDeps(), ...overrides };
  deps.log('[postinstall] Setting up native modules for Electron...\n');

  const { ok, packageName } = checkPlatformPackage(deps);
  if (deps.platform === 'win32') {
    // zeenha fork: Avoid CWE-494 by using only lockfile-verified npm packages for
    // Windows native binaries. Never fetch release assets or rebuild a missing package.
    if (ok) {
      deps.log(`[postinstall] Using locked prebuilt terminal binary from ${packageName}; no compiler needed.`);
      return 0;
    }
    deps.error(buildWindowsRecoveryHelp(packageName, deps.arch));
    return 1;
  }

  if (ok) {
    deps.log('[postinstall] Native modules already built, skipping rebuild.');
    return 0;
  }

  try {
    deps.log('[postinstall] Running electron-rebuild...\n');
    await deps.runElectronRebuild(deps);
    deps.log('\n[postinstall] Native modules built successfully!');
    return 0;
  } catch (error) {
    deps.error('\n[postinstall] Failed to build native modules.\n');
    deps.error('Error:', error.message);
    deps.error('\nYou may need to install build tools for your platform:');
    deps.error('  macOS: xcode-select --install');
    deps.error('  Linux: sudo apt-get install build-essential\n');
    return 1;
  }
}

module.exports = {
  getPlatformPackageName,
  checkPlatformPackage,
  getElectronVersion,
  runElectronRebuild,
  buildWindowsRecoveryHelp,
  defaultDeps,
  main,
};

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error('[postinstall] Unexpected error:', err);
      process.exit(1);
    }
  );
}

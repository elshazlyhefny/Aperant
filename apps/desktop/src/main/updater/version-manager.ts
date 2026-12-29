/**
 * Version management utilities
 *
 * Simplified version that uses only the bundled app version.
 * The "source updater" system has been removed since the backend
 * is bundled with the app and updates via electron-updater.
 */

import { app } from 'electron';

/**
 * Get the current app/framework version from package.json
 *
 * Uses app.getVersion() (from package.json) as the version.
 */
export function getBundledVersion(): string {
  return app.getVersion();
}

/** Split a version into its numeric base and its SemVer prerelease identifiers. */
function parseVersion(version: string): { base: number[]; prerelease: string[] } {
  // Build metadata (+...) never affects precedence.
  const [core] = version.replace(/^v/, '').split('+');
  const dash = core.indexOf('-');
  const baseStr = dash === -1 ? core : core.slice(0, dash);
  const prerelease = dash === -1 ? [] : core.slice(dash + 1).toLowerCase().split('.');
  return { base: baseStr.split('.').map((n) => parseInt(n, 10) || 0), prerelease };
}

/**
 * Compare versions by SemVer precedence.
 * Returns: 1 if a > b, -1 if a < b, 0 if equal
 *
 * zeenha fork: every prerelease identifier counts, so the fork's own versions
 * order correctly. A parser that only knew "beta.N" read
 * 2.8.0-beta.6.zeenha.78 as stable 2.8.0 and called 2.8.0-beta.7 older.
 *
 * - alpha < beta < rc < stable (no prerelease)
 * - 2.8.0-beta.6 < 2.8.0-beta.6.zeenha.78 < 2.8.0-beta.6.zeenha.79 < 2.8.0-beta.7 < 2.8.0
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);

  const baseLength = Math.max(left.base.length, right.base.length);
  for (let i = 0; i < baseLength; i++) {
    const order = Math.sign((left.base[i] || 0) - (right.base[i] || 0));
    if (order !== 0) return order;
  }

  // No prerelease = stable = higher than any prerelease of the same base.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return Math.sign(right.prerelease.length - left.prerelease.length);
  }

  const shared = Math.min(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < shared; i++) {
    const [x, y] = [left.prerelease[i], right.prerelease[i]];
    if (x === y) continue;
    const [xNumeric, yNumeric] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (xNumeric && yNumeric) {
      const order = Math.sign(Number(x) - Number(y));
      if (order !== 0) return order;
      continue;
    }
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(left.prerelease.length - right.prerelease.length);
}

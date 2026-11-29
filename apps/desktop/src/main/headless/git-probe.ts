/** zeenha fork: read-only git rev-parse probes shared by headless preflight and the desktop readiness check. */

import { execFileSync } from 'node:child_process';

export function revParse(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string | null {
  try {
    return execFileSync('git', ['rev-parse', ...args], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...env,
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        // Commit peeling must not fetch missing objects in a partial clone.
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: ''
      }
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Resolve a base branch name to `origin/<base>` or `<base>`, or null when neither ref exists.
 * A base is a ref name, not a revision expression such as main~1, so those never reach git.
 */
export function resolveBaseRef(root: string, base: string, env: NodeJS.ProcessEnv): string | null {
  if (/[~^:]|@\{/.test(base)) return null;
  if (revParse(root, env, '--verify', '--quiet', `refs/remotes/origin/${base}^{commit}`)) return `origin/${base}`;
  if (revParse(root, env, '--verify', '--quiet', `refs/heads/${base}^{commit}`)) return base;
  return null;
}

/** zeenha fork: share the real-Git setup between the gate and evidence suites. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { getIsolatedGitEnv } from '../../../utils/git-env';

/** Several real Git processes per test; generous for a loaded CI runner. */
export const GIT_TEST_TIMEOUT_MS = 60_000;

export function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...getIsolatedGitEnv(), GIT_OPTIONAL_LOCKS: '0' },
    timeout: GIT_TEST_TIMEOUT_MS,
  }).trim();
}

export function commit(repo: string, file: string, content: string, message: string): void {
  writeFileSync(join(repo, file), content);
  gitIn(repo, 'add', file);
  gitIn(repo, 'commit', '-q', '--no-gpg-sign', '-m', message);
}

export function nodeCommand(script: string): string {
  // sh and cmd.exe both accept outer double quotes. Keep the script free of
  // shell expansions, and use process.exitCode so piped output can drain.
  return `node -e "${script}"`;
}

export function setupVerifyGateFixture() {
  let root = '';
  let origin: string;
  let project: string;
  let worktree: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'verify-gate-')));
    origin = join(root, 'origin.git');
    project = join(root, 'project');
    worktree = join(root, 'task');
    // Supply identity even to the gate's merge subprocess, without touching Git config on disk.
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'no-global-gitconfig'));
    vi.stubEnv('GIT_CONFIG_COUNT', '2');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'user.name');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'Verification fixture');
    vi.stubEnv('GIT_CONFIG_KEY_1', 'user.email');
    vi.stubEnv('GIT_CONFIG_VALUE_1', 'fixture@example.com');
    gitIn(root, 'init', '-q', '--bare', '-b', 'main', origin);
    gitIn(root, 'clone', '-q', origin, project);
    gitIn(project, 'checkout', '-q', '-b', 'main');
    commit(project, 'shared.txt', 'one\n', 'initial');
    gitIn(project, 'push', '-q', '-u', 'origin', 'main');
    gitIn(project, 'worktree', 'add', '-q', '-b', 'task/001', worktree, 'main');
    commit(worktree, 'feature.txt', 'feature\n', 'task work');
  }, GIT_TEST_TIMEOUT_MS);

  afterEach(() => {
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
    root = '';
  });

  return {
    get root() { return root; },
    get project() { return project; },
    get worktree() { return worktree; },
    /** A second clone pushes new base commits, as another merged task would. */
    pushToBase(file: string, content: string): void {
      const other = join(root, 'other');
      if (!existsSync(other)) gitIn(root, 'clone', '-q', origin, other);
      gitIn(other, 'pull', '-q', 'origin', 'main');
      commit(other, file, content, `base: ${file}`);
      gitIn(other, 'push', '-q', 'origin', 'main');
    },
    worktreeCount(): number {
      return gitIn(project, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length;
    },
  };
}

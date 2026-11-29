/** zeenha fork: the read-only base ref probe shared by headless preflight and desktop readiness. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveBaseRef, revParse } from '../git-probe';

const COMMIT_ARGS = [
  '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.git/no-hooks',
  'commit', '--allow-empty', '-q', '-m', 'init',
];

let root: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'git-probe-'));
  git('init', '-q', '-b', 'main');
  git(...COMMIT_ARGS);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('resolveBaseRef', () => {
  it('returns the local branch when only refs/heads exists', () => {
    expect(resolveBaseRef(root, 'main', process.env)).toBe('main');
  });

  it('prefers the origin-tracking ref', () => {
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(resolveBaseRef(root, 'main', process.env)).toBe('origin/main');
  });

  it('returns the origin ref when there is no local branch', () => {
    git('update-ref', 'refs/remotes/origin/trunk', 'HEAD');
    expect(resolveBaseRef(root, 'trunk', process.env)).toBe('origin/trunk');
  });

  it('returns null for a missing branch', () => {
    expect(resolveBaseRef(root, 'develop', process.env)).toBeNull();
  });

  it.each(['main~1', 'HEAD^', 'foo:bar', 'main@{u}'])('returns null for the revision expression %s', (base) => {
    expect(resolveBaseRef(root, base, process.env)).toBeNull();
  });

  it('returns null for a directory that does not exist', () => {
    expect(resolveBaseRef(path.join(root, 'missing'), 'main', process.env)).toBeNull();
  });
});

describe('revParse', () => {
  it('returns null outside a Git repository', () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'git-probe-outside-'));
    try {
      expect(revParse(path.join(outside, 'missing'), process.env, '--show-toplevel')).toBeNull();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('resolves HEAD to a commit', () => {
    expect(revParse(root, process.env, '--verify', '--quiet', 'HEAD^{commit}')).toMatch(/^[0-9a-f]{40,64}$/);
  });
});

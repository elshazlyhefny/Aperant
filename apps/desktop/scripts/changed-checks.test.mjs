import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedFiles, selectChecks } from './changed-checks.mjs';

const world = { exists: () => true, testsNaming: () => [] };

test('selects changed sources and lintable files, and ignores files outside the app', () => {
  const checks = selectChecks(
    ['README.md', 'apps/desktop/src/main/a.ts', 'apps/desktop/src/shared/i18n/locales/en/tasks.json', 'apps/desktop/src/__tests__/e2e/x.test.ts'],
    world,
  );
  assert.equal(checks.all, false);
  assert.deepEqual(checks.related, ['src/main/a.ts', 'src/shared/i18n/locales/en/tasks.json']);
  assert.ok(checks.lint.includes('src/main/a.ts'));
  assert.ok(!checks.lint.includes('README.md'));
});

test('a config, lockfile or shared test setup change checks everything', () => {
  for (const file of ['package-lock.json', 'apps/desktop/package.json', 'apps/desktop/vitest.config.ts', 'apps/desktop/tsconfig.json', 'apps/desktop/src/__tests__/setup.ts', 'apps/desktop/src/__mocks__/electron.ts']) {
    assert.equal(selectChecks([file], world).all, true, file);
  }
});

test('a prompt change selects the guard tests that read it, even when it was deleted', () => {
  const guard = 'src/main/ai/prompts/__tests__/agent-prompts-efficiency.test.ts';
  const checks = selectChecks(['apps/desktop/prompts/coder.md'], {
    exists: () => false,
    testsNaming: (name) => (name === 'coder.md' ? [guard] : []),
  });
  assert.deepEqual(checks.related, [guard]);
  assert.deepEqual(checks.lint, []);
});

function fakeGit({ refs = {}, committed = '', dirty = '', untracked = '', merging = false }) {
  return (args) => {
    if (args[0] === 'merge-base') return refs[args[2]] ?? null;
    if (args[0] === 'rev-parse') return merging ? 'abc\n' : null;
    if (args[0] === 'ls-files') return untracked;
    return args.at(-2) === '-z' ? dirty : committed;
  };
}

test('prefers the gate base and includes uncommitted work', () => {
  const git = fakeGit({ refs: { gate: 'mb\n' }, committed: 'b.ts\0a.ts\0', dirty: 'c.ts\0', untracked: 'd.ts\0a.ts\0' });
  assert.deepEqual(changedFiles(git, 'gate'), ['a.ts', 'b.ts', 'c.ts', 'd.ts']);
});

test('leaves out what an uncommitted base merge brought in', () => {
  const git = fakeGit({ refs: { gate: 'mb\n' }, committed: 'a.ts\0', dirty: 'from-base.ts\0', merging: true });
  assert.deepEqual(changedFiles(git, 'gate'), ['a.ts']);
});

test('reports no base instead of an empty change list', () => {
  assert.equal(changedFiles(fakeGit({}), undefined), null);
});

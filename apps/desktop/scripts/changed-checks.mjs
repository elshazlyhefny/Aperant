#!/usr/bin/env node
/**
 * zeenha fork: lint, or run the unit tests of, only what this branch changed.
 *
 *   npm run lint:changed
 *   npm run test:changed
 *
 * Every task used to run the whole unit suite in its verify gate, several times
 * when QA sent it back, and CI then ran the same suite again on the pull
 * request. Agents and the gate now run this; the full suite stays in CI
 * (.github/workflows/ci.yml), which must pass before a merge.
 *
 * The base is APERANT_BASE_COMMIT (set by the verify gate), else origin/zeenha,
 * else zeenha. Changes are counted from the merge base, so commits that only
 * exist on the base are not checked. If the base cannot be found, or a file that
 * can affect every test changed, everything runs: never a silent pass.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_PREFIX = 'apps/desktop/';
const BASE_REFS = ['origin/zeenha', 'zeenha'];

/** A change to one of these can affect any test, or any lint result. */
const AFFECTS_EVERYTHING = [
  /^package(-lock)?\.json$/,
  /^tsconfig.*\.json$/,
  /^vitest\.config\.ts$/,
  /^biome\.jsonc?$/,
  /^src\/__mocks__\//,
  /^src\/__tests__\/(setup|global-tmpdir)\.ts$/,
];
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const LINTABLE = /\.(ts|tsx|js|jsx|mjs|cjs|json|jsonc|css)$/;
const TEST = /\.(test|spec)\.tsx?$/;
/** The same selection as `npm run test:unit`. */
const NOT_UNIT = /^src\/__tests__\/(integration|e2e)\//;

/**
 * Decide what to check. `files` are repository-relative; `testsNaming(name)`
 * returns the unit tests whose text mentions a file name.
 */
export function selectChecks(files, { exists, testsNaming }) {
  const all = files.some((file) => {
    if (file === 'package-lock.json' || file === 'package.json') return true;
    return file.startsWith(APP_PREFIX) && AFFECTS_EVERYTHING.some((p) => p.test(file.slice(APP_PREFIX.length)));
  });

  const present = files.filter(exists);
  const inApp = present.filter((f) => f.startsWith(APP_PREFIX)).map((f) => f.slice(APP_PREFIX.length));
  const sources = inApp.filter((f) => f.startsWith('src/') && !NOT_UNIT.test(f));

  // Prompts, workflows and scripts are read from disk by guard tests, so the
  // import graph does not lead to those tests. Find them by the file's name.
  const guards = new Set();
  for (const file of files) {
    const relative = file.startsWith(APP_PREFIX) ? file.slice(APP_PREFIX.length) : file;
    if (relative.startsWith('src/') && CODE.test(relative)) continue;
    for (const test of testsNaming(path.posix.basename(relative))) guards.add(test);
  }

  return {
    all,
    lint: inApp.filter((f) => LINTABLE.test(f)),
    related: [...new Set([...sources, ...guards])].sort(),
  };
}

function git(args) {
  const result = spawnSync('git', args, { cwd: APP_DIR, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

/** Repository-relative changed files, or null when there is no base to compare with. */
export function changedFiles(runGit = git, baseCommit = process.env.APERANT_BASE_COMMIT) {
  let mergeBase = null;
  for (const ref of [baseCommit, ...BASE_REFS]) {
    if (!ref) continue;
    mergeBase = runGit(['merge-base', 'HEAD', ref])?.trim();
    if (mergeBase) break;
  }
  if (!mergeBase) return null;

  const outputs = [runGit(['diff', '--name-only', '--no-renames', '-z', mergeBase, 'HEAD'])];
  // The verify gate merges the base without committing, so there the index and
  // working tree hold the base's changes too. Anywhere else they are ours.
  if (runGit(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']) === null) {
    outputs.push(runGit(['diff', '--name-only', '--no-renames', '-z', 'HEAD']));
    outputs.push(runGit(['ls-files', '--full-name', '--others', '--exclude-standard', '-z', ':/']));
  }
  if (outputs.includes(null)) return null;
  return [...new Set(outputs.join('').split('\0').filter(Boolean))].sort();
}

function unitTests(dir = 'src') {
  return readdirSync(path.join(APP_DIR, dir), { recursive: true, encoding: 'utf-8' })
    .map((f) => path.posix.join(dir, f.split(path.sep).join('/')))
    .filter((f) => TEST.test(f) && !NOT_UNIT.test(f));
}

function testsNaming() {
  let contents;
  return (name) => {
    contents ??= unitTests().map((file) => [file, readFileSync(path.join(APP_DIR, file), 'utf-8')]);
    return contents.filter(([, text]) => text.includes(name)).map(([file]) => file);
  };
}

function run(command, args) {
  // npm puts node_modules/.bin on PATH. A .cmd shim on Windows needs a shell.
  const result = spawnSync(command, args, { cwd: APP_DIR, stdio: 'inherit', shell: path.sep === '\\' });
  if (result.error) console.error(result.error.message);
  return result.status ?? 1;
}

function main(mode) {
  if (mode !== 'lint' && mode !== 'test') {
    console.error('usage: node scripts/changed-checks.mjs <lint|test>');
    return 2;
  }
  const files = changedFiles();
  const repoRoot = path.resolve(APP_DIR, '../..');
  const checks = files && selectChecks(files, {
    exists: (f) => existsSync(path.join(repoRoot, f)),
    testsNaming: testsNaming(),
  });

  if (!checks || checks.all) {
    console.log(checks
      ? 'A file that can affect everything changed: checking everything.'
      : 'No base commit to compare with: checking everything.');
    return mode === 'lint' ? run('npm', ['run', 'lint']) : run('npm', ['run', 'test:unit']);
  }

  const targets = mode === 'lint' ? checks.lint : checks.related;
  if (targets.length === 0) {
    console.log(`Nothing to ${mode}: none of the ${files.length} changed file(s) needs it.`);
    return 0;
  }
  console.log(`${mode}: ${targets.length} file(s) selected from ${files.length} changed file(s).`);
  if (mode === 'lint') return run('biome', ['check', '--no-errors-on-unmatched', ...targets]);
  return run('vitest', [
    'related', '--run', '--passWithNoTests',
    '--exclude', 'src/__tests__/integration/', '--exclude', 'src/__tests__/e2e/',
    ...targets,
  ]);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv[2]);
}

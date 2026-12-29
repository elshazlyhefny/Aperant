/**
 * zeenha fork: check which commits and versions a beta release accepts.
 * Run with: node --test scripts/release-source.test.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveReleaseSource } from './release-source.mjs';

const INSTALLED = '2.8.0-beta.6.zeenha.78';
const script = fileURLToPath(new URL('./release-source.mjs', import.meta.url));
const workflow = readFileSync(new URL('../.github/workflows/beta-release.yml', import.meta.url), 'utf8');
let root;
let clone;
let commits;

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@aperant.invalid', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

function commit(cwd, version, message) {
  mkdirSync(join(cwd, 'apps', 'desktop'), { recursive: true });
  writeFileSync(join(cwd, 'apps', 'desktop', 'package.json'), JSON.stringify({ version, message }));
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'release-source-test-'));
  const origin = join(root, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '--initial-branch=zeenha');
  const old = commit(origin, '2.8.0-beta.6.zeenha.77', 'old');
  const baseline = commit(origin, INSTALLED, 'baseline');
  const candidate = commit(origin, INSTALLED, 'candidate');
  git(origin, 'tag', 'v2.8.0-beta.8');
  git(origin, 'checkout', '-b', 'develop', old);
  const upstream = commit(origin, '2.8.0-beta.6', 'upstream');
  git(origin, 'checkout', 'zeenha');
  clone = join(root, 'clone');
  git(root, 'clone', origin, clone);
  commits = { old, baseline, candidate, upstream };
});

after(() => rmSync(root, { recursive: true, force: true }));

const resolve = (overrides = {}) => resolveReleaseSource({
  commit: commits.candidate, baseline: commits.baseline, version: '2.8.0-beta.7', official: false, cwd: clone, ...overrides,
});

test('a dry run and a release of the same input build the same commit', () => {
  const dryRun = resolve();
  const release = resolve({ official: true, workflowRef: 'refs/heads/zeenha' });
  assert.deepEqual(dryRun, { commit: commits.candidate, version: '2.8.0-beta.7' });
  assert.deepEqual(release, dryRun);
});

test('refuses commits that are not on zeenha or not named by a full SHA', () => {
  assert.throws(() => resolve({ commit: commits.upstream }), /not on the zeenha branch/);
  assert.throws(() => resolve({ commit: '0'.repeat(40) }), /not on the zeenha branch/);
  for (const name of ['zeenha', 'develop', commits.candidate.slice(0, 12), '', undefined, '--all']) {
    assert.throws(() => resolve({ commit: name }), /full 40-character commit SHA/);
  }
  assert.throws(() => resolve({ commit: commits.old }), /older than the baseline/);
});

test('refuses versions that the installed zeenha.78 would not treat as an upgrade', () => {
  for (const version of ['2.8.0-beta.6', '2.8.0-beta.5', '2.8.0-alpha.9', '2.7.9-beta.9']) {
    assert.throws(() => resolve({ version }), /is not higher than 2\.8\.0-beta\.6\.zeenha\.78/);
  }
  for (const version of ['2.8.0-beta.10', '2.8.0-rc.1', '2.8.1-beta.1']) assert.equal(resolve({ version }).version, version);
  for (const version of ['2.8.0', '2.8.0-beta.07', '2.8.0-beta.7.zeenha.1', '2.8.0-beta.7; id', '']) {
    assert.throws(() => resolve({ version }), /must look like/);
  }
});

test('refuses a version that is already tagged', () => {
  assert.throws(() => resolve({ version: '2.8.0-beta.8' }), /already exists/);
});

test('publishes only from the zeenha branch', () => {
  for (const workflowRef of ['refs/heads/feature', undefined]) {
    assert.throws(() => resolve({ official: true, workflowRef }), /Publish only from the zeenha branch/);
  }
});

test('the command writes the job outputs and treats a missing --official as a release', () => {
  const output = join(root, 'github-output');
  const run = (...extra) => spawnSync(process.execPath, [script, '--commit', commits.candidate, '--baseline', commits.baseline,
    '--version', '2.8.0-beta.7', ...extra], { cwd: clone, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GITHUB_OUTPUT: output } });
  assert.equal(run('--official', 'false').status, 0);
  assert.equal(readFileSync(output, 'utf8'), `commit=${commits.candidate}\nversion=2.8.0-beta.7\n`);
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^::error::Publish only/);
});

// The workflow itself cannot run here, so check the parts that decide what is built and published.
const jobs = Object.fromEntries(workflow.slice(workflow.indexOf('\njobs:\n')).split(/\n(?= {2}[a-z][a-z0-9-]*:\n)/).slice(1)
  .map((text) => [/^ {2}([a-z0-9-]+):/.exec(text)[1], text]));

test('every job that builds, tests or publishes the app uses the resolved commit', () => {
  assert.doesNotMatch(workflow, /ref:.*develop|'develop'/);
  for (const name of ['build-macos-intel', 'build-macos-arm64', 'build-windows', 'build-linux', 'finalize-notarization', 'create-release', 'dry-run-summary']) {
    const checkout = /uses: actions\/checkout@.*\n\s+with:\n\s+ref: (.*)/.exec(jobs[name]);
    assert.equal(checkout?.[1], '${{ needs.resolve-source.outputs.commit }}', name);
  }
  assert.match(jobs['upgrade-rehearsal'], /COMMIT: \$\{\{ needs\.resolve-source\.outputs\.commit \}\}/);
});

test('packaging never publishes, and a release waits for the rehearsal and both supported builds', () => {
  const packaging = workflow.match(/npm run package:.*/g);
  assert.equal(packaging.length, 4);
  for (const line of packaging) assert.match(line, /--publish never/);
  assert.match(jobs['create-release'], /!inputs\.dry_run/);
  for (const need of ['resolve-source', 'signing-preflight', 'upgrade-rehearsal', 'build-windows', 'build-linux']) {
    assert.match(jobs['create-release'], new RegExp(`needs\\.${need}\\.result == 'success'`));
  }
  assert.deepEqual(Object.keys(jobs).filter((name) => /git push|action-gh-release/.test(jobs[name])), ['create-release']);
});

test('macOS builds are left out of a release unless include_macos is set', () => {
  assert.match(workflow, /include_macos:\n(?:.*\n){2}\s+default: false/);
  for (const name of ['build-macos-intel', 'build-macos-arm64']) {
    assert.match(jobs[name], /if: \$\{\{ inputs\.dry_run \|\| inputs\.include_macos \}\}/);
  }
});

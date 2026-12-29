#!/usr/bin/env node
/**
 * zeenha fork: decide which commit a beta release is built from.
 *
 * The workflow used to build `develop`, a frozen copy of upstream, and a dry
 * run could build other code than the release that followed it. Every job now
 * uses the one commit this script accepts.
 *
 * Usage:
 *   node scripts/release-source.mjs --commit <full SHA> --version <X.Y.Z-beta.N>
 *     --baseline <full SHA> --official <true|false> [--workflow-ref <ref>]
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { compareVersions } from './smoke-desktop-linux.mjs';

export const TRUNK = 'refs/remotes/origin/zeenha';
const TRUNK_REF = 'refs/heads/zeenha';
const FULL_SHA = /^[0-9a-f]{40}$/;
const BETA_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-(beta|alpha|rc)\.(0|[1-9]\d*)$/;

function gitIn(cwd) {
  return (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function succeeds(run) {
  try {
    run();
    return true;
  } catch {
    return false;
  }
}

/** Throws with the reason when the commit or version must not be released. */
export function resolveReleaseSource({ commit, version, baseline, official, workflowRef, cwd = process.cwd() }) {
  const git = gitIn(cwd);
  const require = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  require(BETA_VERSION.test(version ?? ''), 'Version must look like X.Y.Z-beta.N, for example 2.8.0-beta.7.');
  for (const [name, sha] of [['Commit', commit], ['Baseline', baseline]]) {
    require(FULL_SHA.test(sha ?? ''), `${name} must be a full 40-character commit SHA, not a branch, tag or short SHA.`);
    require(succeeds(() => git('merge-base', '--is-ancestor', sha, TRUNK)), `${name} ${sha} is not on the zeenha branch.`);
  }
  require(succeeds(() => git('merge-base', '--is-ancestor', baseline, commit)), 'The commit is older than the baseline it must upgrade.');

  for (const [name, sha] of [['the commit', commit], ['the baseline', baseline]]) {
    const current = JSON.parse(git('show', `${sha}:apps/desktop/package.json`)).version;
    require(compareVersions(version, current) > 0, `Version ${version} is not higher than ${current}, the version of ${name}.`);
  }
  require(git('ls-remote', '--tags', 'origin', `refs/tags/v${version}`) === '', `Tag v${version} already exists. Use a new version.`);
  // The checks run from the workflow's own branch, so only the trunk's copy may publish.
  require(!official || workflowRef === TRUNK_REF, 'Publish only from the zeenha branch. Other branches can only do a dry run.');
  return { commit, version };
}

function main() {
  const { values } = parseArgs({ options: {
    commit: { type: 'string' }, version: { type: 'string' }, baseline: { type: 'string' },
    official: { type: 'string' }, 'workflow-ref': { type: 'string' },
  } });
  // Anything but an explicit "false" gets the stricter checks.
  const official = values.official !== 'false';
  const source = resolveReleaseSource({ ...values, official, workflowRef: values['workflow-ref'] });
  process.stdout.write(`${official ? 'Release' : 'Dry run'} ${source.version} builds commit ${source.commit}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `commit=${source.commit}\nversion=${source.version}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`::error::${error.message.split('\n')[0]}\n`);
    process.exitCode = 1;
  }
}

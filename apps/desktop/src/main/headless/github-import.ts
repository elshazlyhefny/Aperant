/**
 * zeenha fork: headless intake for one explicitly selected GitHub issue.
 * It only reads the issue and writes a local backlog spec; it never queues,
 * runs, calls a model, posts to GitHub, or pushes.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { GitHubAPIError, githubFetch, normalizeRepoReference } from '../ipc-handlers/github/github-api';
import {
  buildGitHubIssueImportDescription,
  createOrReuseGitHubIssueSpec,
  parseGitHubIssueUrl,
} from '../ipc-handlers/github/issue-spec-core';
import { parseEnvFile } from '../ipc-handlers/utils';
import { SpecNumberLockError } from '../utils/spec-number-lock';
import type { HeadlessProject } from './task-store';

const ENV_FILE = '.env';
const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

type ImportResult =
  | { ok: true; result: 'created' | 'already_imported'; specId: string; specDir: string; repo: string; issueNumber: number }
  | { ok: false; error: string };

function readGitHubEnvVars(project: HeadlessProject): Record<string, string> | null {
  if (!project.autoBuildPath) return null;
  try {
    return parseEnvFile(readFileSync(path.join(project.path, project.autoBuildPath, ENV_FILE), 'utf-8'));
  } catch {
    return null;
  }
}

export async function importGitHubIssue(
  project: HeadlessProject,
  opt: { issueNumber: number; repo?: string; baseBranch?: string },
  deps: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<ImportResult> {
  const vars = readGitHubEnvVars(project);
  const repo = normalizeRepoReference(vars?.GITHUB_REPO ?? '');
  if (!REPO_PATTERN.test(repo)) {
    return { ok: false, error: `GitHub repository is not configured: set GITHUB_REPO=owner/name in .auto-claude/${ENV_FILE}` };
  }

  if (opt.repo !== undefined) {
    const requested = normalizeRepoReference(opt.repo);
    if (!REPO_PATTERN.test(requested) || requested.toLowerCase() !== repo.toLowerCase()) {
      return { ok: false, error: `Repository mismatch: requested ${opt.repo}, project is configured for ${repo}` };
    }
  }

  const env = deps.env ?? process.env;
  const token = vars?.GITHUB_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN;
  if (!token) {
    return { ok: false, error: `No GitHub token: set GITHUB_TOKEN in .auto-claude/${ENV_FILE}, or GITHUB_TOKEN/GH_TOKEN in the environment` };
  }

  const { issueNumber } = opt;
  const ref = `${repo}#${issueNumber}`;
  let payload: unknown;
  try {
    payload = await githubFetch(token, `/repos/${repo}/issues/${issueNumber}`, {}, deps.fetch ?? fetch);
  } catch (error) {
    // The API error message may contain the response body. Only expose its status.
    if (!(error instanceof GitHubAPIError)) {
      return { ok: false, error: `Could not fetch ${ref} (network error)` };
    }
    switch (error.statusCode) {
      case 404:
      case 410:
        return { ok: false, error: `Issue ${ref} not found` };
      case 401:
      case 403:
        return { ok: false, error: `No access to ${ref} (check the token's repository access)` };
      default:
        return { ok: false, error: `Could not fetch ${ref} (HTTP ${error.statusCode})` };
    }
  }

  const unexpectedResponse = `Could not fetch ${ref} (unexpected response)`;
  if (!payload || typeof payload !== 'object') return { ok: false, error: unexpectedResponse };

  const { pull_request: pullRequest, html_url: htmlUrl, number, title, body, labels: rawLabels } = payload as Record<string, unknown>;
  if (pullRequest !== undefined && pullRequest !== null) {
    return { ok: false, error: `${ref} is a pull request, not an issue` };
  }

  // Check the URL before the number field: transfers often change both repo and number.
  const identity = parseGitHubIssueUrl(htmlUrl);
  if (!identity || typeof htmlUrl !== 'string') {
    return { ok: false, error: `Repository mismatch: GitHub returned an unexpected URL for ${ref}` };
  }
  if (identity.repo.toLowerCase() !== repo.toLowerCase() || identity.issueNumber !== issueNumber) {
    return { ok: false, error: `Repository mismatch: ${ref} now lives at ${identity.repo}#${identity.issueNumber}` };
  }
  if (number !== issueNumber) {
    return { ok: false, error: `Repository mismatch: GitHub returned a different issue for ${ref}` };
  }
  if (typeof title !== 'string' || !title.trim()) return { ok: false, error: unexpectedResponse };

  const labels = Array.isArray(rawLabels) ? rawLabels.flatMap((label: unknown) => {
    if (typeof label === 'string') return [label];
    if (label && typeof label === 'object' && 'name' in label && typeof label.name === 'string') return [label.name];
    return [];
  }) : [];
  try {
    const { status, specId, specDir } = await createOrReuseGitHubIssueSpec(project, {
      repo,
      issueNumber,
      title,
      description: buildGitHubIssueImportDescription({
        number: issueNumber,
        title,
        body: typeof body === 'string' ? body : null,
        html_url: htmlUrl,
        labels,
      }),
      htmlUrl,
      labels,
    }, { settings: undefined, baseBranch: opt.baseBranch, reuseExisting: true });
    return { ok: true, result: status === 'existing' ? 'already_imported' : 'created', specId, specDir, repo, issueNumber };
  } catch (error) {
    const message = error instanceof SpecNumberLockError || error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Could not import ${ref}: ${message}` };
  }
}

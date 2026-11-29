/**
 * zeenha fork: Electron-free GitHub issue spec creation shared by desktop
 * spec-utils.ts and the headless CLI, so both use the same files and dedupe.
 */

import type { Dirent } from 'fs';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { AUTO_BUILD_PATHS, getSpecsDir } from '../../../shared/constants';
import type { TaskCategory, TaskMetadata } from '../../../shared/types';
import type { AppSettings } from '../../../shared/types/settings';
import { applyDefaultTaskAgent } from '../../utils/default-task-agent';
import { allocateSpecDir } from '../../utils/spec-number-lock';
import { labelMatchesWholeWord } from '../shared/label-utils';
import { sanitizeStringArray, sanitizeText, sanitizeUrl } from '../shared/sanitize';

const TASK_METADATA = 'task_metadata.json';

/**
 * Determine task category based on GitHub issue labels
 * Maps to TaskCategory type from shared/types/task.ts
 */
export function determineCategoryFromLabels(labels: string[]): TaskCategory {
  const lowerLabels = labels.map(l => l.toLowerCase());

  // Check for bug labels
  if (lowerLabels.some(l => l.includes('bug') || l.includes('defect') || l.includes('error') || l.includes('fix'))) {
    return 'bug_fix';
  }

  // Check for security labels
  if (lowerLabels.some(l => l.includes('security') || l.includes('vulnerability') || l.includes('cve'))) {
    return 'security';
  }

  // Check for performance labels
  if (lowerLabels.some(l => l.includes('performance') || l.includes('optimization') || l.includes('speed'))) {
    return 'performance';
  }

  // Check for UI/UX labels
  if (lowerLabels.some(l => l.includes('ui') || l.includes('ux') || l.includes('design') || l.includes('styling'))) {
    return 'ui_ux';
  }

  // Check for infrastructure labels
  // Use whole-word matching for 'ci' and 'cd' to avoid false positives like 'acid' or 'decide'
  if (lowerLabels.some(l =>
    l.includes('infrastructure') ||
    l.includes('devops') ||
    l.includes('deployment') ||
    labelMatchesWholeWord(l, 'ci') ||
    labelMatchesWholeWord(l, 'cd')
  )) {
    return 'infrastructure';
  }

  // Check for testing labels
  if (lowerLabels.some(l => l.includes('test') || l.includes('testing') || l.includes('qa'))) {
    return 'testing';
  }

  // Check for refactoring labels
  if (lowerLabels.some(l => l.includes('refactor') || l.includes('cleanup') || l.includes('maintenance') || l.includes('chore') || l.includes('tech-debt') || l.includes('technical debt'))) {
    return 'refactoring';
  }

  // Check for documentation labels
  if (lowerLabels.some(l => l.includes('documentation') || l.includes('docs'))) {
    return 'documentation';
  }

  // Check for enhancement/feature labels (default)
  // This catches 'enhancement', 'feature', 'improvement', or any unlabeled issues
  return 'feature';
}

export function buildGitHubIssueImportDescription(issue: {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  labels: string[];
}): string {
  const labelsString = issue.labels.join(', ');
  return `# ${issue.title}

**GitHub Issue:** [#${issue.number}](${issue.html_url})
${labelsString ? `**Labels:** ${labelsString}` : ''}

## Description

${issue.body || 'No description provided.'}
`;
}

export function parseGitHubIssueUrl(url: unknown): { repo: string; issueNumber: number } | null {
  if (typeof url !== 'string') return null;

  try {
    const parsed = new URL(url);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.host.toLowerCase() !== 'github.com' ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }

    const match = /^\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/issues\/([1-9]\d*)$/.exec(parsed.pathname);
    if (!match) return null;
    const issueNumber = Number(match[3]);
    return Number.isSafeInteger(issueNumber) ? { repo: `${match[1]}/${match[2]}`, issueNumber } : null;
  } catch {
    return null;
  }
}

export function findExistingGitHubIssueSpec(specsDir: string, repo: string, issueNumber: number): string | null {
  let entries: Dirent[];
  try {
    entries = readdirSync(specsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const normalizedRepo = repo.toLowerCase();
  let best: { name: string; number: bigint | null } | undefined;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    try {
      const metadata = JSON.parse(readFileSync(path.join(specsDir, entry.name, TASK_METADATA), 'utf-8')) as TaskMetadata | null;
      if (metadata?.sourceType !== 'github' || metadata.githubIssueNumber !== issueNumber) continue;
      const identity = parseGitHubIssueUrl(metadata.githubUrl);
      if (identity?.issueNumber !== issueNumber || identity.repo.toLowerCase() !== normalizedRepo) continue;

      const prefix = /^(\d+)-/.exec(entry.name);
      const number = prefix ? BigInt(prefix[1]) : null;
      if (
        !best ||
        (number !== null && (best.number === null || number < best.number)) ||
        (number === best.number && entry.name < best.name)
      ) {
        best = { name: entry.name, number };
      }
    } catch {
      // Ignore specs with missing, unreadable, or malformed metadata.
    }
  }
  return best?.name ?? null;
}

export interface GitHubIssueSpecInput {
  repo: string;
  issueNumber: number;
  title: string;
  description: string;
  htmlUrl: string;
  labels: string[];
}

export interface GitHubIssueSpecOptions {
  settings?: Partial<AppSettings>;
  baseBranch?: string;
  reuseExisting: boolean;
}

export interface GitHubIssueSpecResult {
  status: 'created' | 'existing';
  specId: string;
  specDir: string;
  taskDescription: string;
  metadata: TaskMetadata;
}

export async function createOrReuseGitHubIssueSpec(
  project: { path: string; autoBuildPath?: string },
  input: GitHubIssueSpecInput,
  options: GitHubIssueSpecOptions
): Promise<GitHubIssueSpecResult> {
  const safeTitle = sanitizeText(input.title, 500);
  const safeDescription = sanitizeText(input.description, 50000, true);
  const safeUrl = sanitizeUrl(input.htmlUrl);
  const safeLabels = sanitizeStringArray(input.labels, 50, 200);
  const specsDir = path.join(project.path, getSpecsDir(project.autoBuildPath));

  // zeenha fork: keep the duplicate lookup and all writes under one lock.
  const allocated = await allocateSpecDir<string, { taskDescription: string; metadata: TaskMetadata }>(project, safeTitle, {
    beforeAllocate: () => {
      if (!options.reuseExisting) return undefined;
      const found = findExistingGitHubIssueSpec(specsDir, input.repo, input.issueNumber);
      return found ? { skip: found } : undefined;
    },
    afterCreate: ({ specDir }) => {
      try {
        const now = new Date().toISOString();
        const implementationPlan = {
          feature: safeTitle,
          description: safeDescription,
          created_at: now,
          updated_at: now,
          status: 'pending',
          phases: []
        };
        // lgtm[js/http-to-file-access] - specDir is controlled, slugifiedTitle sanitizes input
        writeFileSync(
          path.join(specDir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN),
          JSON.stringify(implementationPlan, null, 2),
          'utf-8'
        );

        const requirements = {
          task_description: safeDescription,
          workflow_type: 'feature'
        };
        // lgtm[js/http-to-file-access] - specDir is controlled, slugifiedTitle sanitizes input
        writeFileSync(
          path.join(specDir, AUTO_BUILD_PATHS.REQUIREMENTS),
          JSON.stringify(requirements, null, 2),
          'utf-8'
        );

        const metadata: TaskMetadata = applyDefaultTaskAgent({
          sourceType: 'github',
          githubIssueNumber: input.issueNumber,
          githubUrl: safeUrl,
          category: determineCategoryFromLabels(safeLabels),
          ...(options.baseBranch && { baseBranch: options.baseBranch })
        }, options.settings);
        // lgtm[js/http-to-file-access] - specDir is controlled, slugifiedTitle sanitizes input
        writeFileSync(path.join(specDir, TASK_METADATA), JSON.stringify(metadata, null, 2), 'utf-8');

        return { taskDescription: safeDescription, metadata };
      } catch (error) {
        // The allocator leaves the directory behind on failure; remove it before releasing the lock.
        rmSync(specDir, { recursive: true, force: true });
        throw error;
      }
    }
  });

  if ('skipped' in allocated) {
    const specId = allocated.skipped;
    const specDir = path.join(specsDir, specId);
    let taskDescription = '';
    let metadata: TaskMetadata = {};
    try {
      const requirements = JSON.parse(readFileSync(path.join(specDir, AUTO_BUILD_PATHS.REQUIREMENTS), 'utf-8'));
      if (typeof requirements?.task_description === 'string') taskDescription = requirements.task_description;
    } catch {
      // Existing specs may not have readable requirements.
    }
    try {
      const stored = JSON.parse(readFileSync(path.join(specDir, TASK_METADATA), 'utf-8'));
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) metadata = stored;
    } catch {
      // The metadata might have been removed since the lookup.
    }
    return { status: 'existing', specId, specDir, taskDescription, metadata };
  }

  return { status: 'created', specId: allocated.specId, specDir: allocated.specDir, ...allocated.created };
}

/**
 * Utility functions for spec creation and management
 */

import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { AUTO_BUILD_PATHS } from '../../../shared/constants';
import type { Project, TaskMetadata } from '../../../shared/types';
import { readSettingsFile } from '../../settings-utils';
import { createOrReuseGitHubIssueSpec, parseGitHubIssueUrl } from './issue-spec-core';
import { debugLog } from './utils/logger';

export interface SpecCreationData {
  specId: string;
  specDir: string;
  taskDescription: string;
  metadata: TaskMetadata;
}

/**
 * Create a new spec for investigation or autofix, even if the issue was already imported.
 */
export async function createSpecForIssue(
  project: Project,
  issueNumber: number,
  issueTitle: string,
  taskDescription: string,
  githubUrl: string,
  labels: string[] = [],
  baseBranch?: string
): Promise<SpecCreationData> {
  const spec = await createOrReuseGitHubIssueSpec(
    project,
    {
      repo: parseGitHubIssueUrl(githubUrl)?.repo ?? '',
      issueNumber,
      title: issueTitle,
      description: taskDescription,
      htmlUrl: githubUrl,
      labels,
    },
    { settings: readSettingsFile(), baseBranch, reuseExisting: false }
  );
  return {
    specId: spec.specId,
    specDir: spec.specDir,
    taskDescription: spec.taskDescription,
    metadata: spec.metadata,
  };
}

// zeenha fork: delegate desktop imports to the shared core so dedupe and
// file writes happen under the same spec-number lock as CLI imports.
export async function createOrReuseSpecForIssue(
  project: Project,
  issueNumber: number,
  issueTitle: string,
  taskDescription: string,
  githubUrl: string,
  labels: string[] = [],
  baseBranch?: string
): Promise<SpecCreationData & { status: 'created' | 'existing' }> {
  const identity = parseGitHubIssueUrl(githubUrl);
  return createOrReuseGitHubIssueSpec(
    project,
    {
      repo: identity?.repo ?? '',
      issueNumber,
      title: issueTitle,
      description: taskDescription,
      htmlUrl: githubUrl,
      labels,
    },
    { settings: readSettingsFile(), baseBranch, reuseExisting: identity !== null }
  );
}

/**
 * Build issue context with comments
 */
export function buildIssueContext(
  issueNumber: number,
  issueTitle: string,
  issueBody: string | undefined,
  labels: string[],
  htmlUrl: string,
  comments: Array<{ body: string; user: { login: string } }>
): string {
  return `
# GitHub Issue #${issueNumber}: ${issueTitle}

${issueBody || 'No description provided.'}

${comments.length > 0 ? `## Comments (${comments.length}):
${comments.map(c => `**${c.user.login}:** ${c.body}`).join('\n\n')}` : ''}

**Labels:** ${labels.join(', ') || 'None'}
**URL:** ${htmlUrl}
`;
}

/**
 * Build investigation task description
 */
export function buildInvestigationTask(
  issueNumber: number,
  issueTitle: string,
  issueContext: string
): string {
  return `Investigate GitHub Issue #${issueNumber}: ${issueTitle}

${issueContext}

Please analyze this issue and provide:
1. A brief summary of what the issue is about
2. A proposed solution approach
3. The files that would likely need to be modified
4. Estimated complexity (simple/standard/complex)
5. Acceptance criteria for resolving this issue`;
}

/**
 * Update implementation plan status
 * Used to immediately update the plan file so the frontend shows the correct status
 */
export function updateImplementationPlanStatus(specDir: string, status: string): void {
  const planPath = path.join(specDir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN);

  try {
    const content = readFileSync(planPath, 'utf-8');
    const plan = JSON.parse(content);
    plan.status = status;
    plan.updated_at = new Date().toISOString();
    writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf-8');
  } catch (error) {
    // File doesn't exist or couldn't be read - this is expected for new specs
    // Log legitimate errors (malformed JSON, disk write failures, permission errors)
    if (error instanceof Error && error.message && !error.message.includes('ENOENT')) {
      debugLog('spec-utils', `Failed to update implementation plan status: ${error.message}`);
    }
  }
}

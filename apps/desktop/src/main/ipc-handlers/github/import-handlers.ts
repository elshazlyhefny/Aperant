/**
 * GitHub issue import IPC handlers
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../../shared/constants';
import type { GitHubImportResult, IPCResult, Task } from '../../../shared/types';
import type { AgentManager } from '../../agent';
import { projectStore } from '../../project-store';
import { buildGitHubIssueImportDescription } from './issue-spec-core';
import { createOrReuseSpecForIssue } from './spec-utils';
import { getGitHubConfig, githubFetch } from './utils';

/**
 * Import multiple GitHub issues as tasks
 */
export function registerImportIssues(agentManager: AgentManager): void {
  ipcMain.handle(
    IPC_CHANNELS.GITHUB_IMPORT_ISSUES,
    async (_, projectId: string, issueNumbers: number[]): Promise<IPCResult<GitHubImportResult>> => {
      const project = projectStore.getProject(projectId);
      if (!project) {
        return { success: false, error: 'Project not found' };
      }

      const config = getGitHubConfig(project);
      if (!config) {
        return { success: false, error: 'No GitHub token or repository configured' };
      }

      let imported = 0;
      let failed = 0;
      const errors: string[] = [];
      const tasks: Task[] = [];

      for (const issueNumber of issueNumbers) {
        try {
          // Fetch issue details
          const issue = await githubFetch(
            config.token,
            `/repos/${config.repo}/issues/${issueNumber}`
          ) as {
            number: number;
            title: string;
            body?: string;
            labels: Array<{ name: string }>;
            html_url: string;
          };

          const labelNames = issue.labels.map(l => l.name);
          const description = buildGitHubIssueImportDescription({
            number: issue.number,
            title: issue.title,
            body: issue.body,
            html_url: issue.html_url,
            labels: labelNames,
          });

          const specData = await createOrReuseSpecForIssue(
            project,
            issue.number,
            issue.title,
            description,
            issue.html_url,
            labelNames,
            project.settings?.mainBranch
          );

          // zeenha fork: don't restart spec creation for issues already imported by the desktop or CLI.
          if (specData.status === 'created') {
            agentManager.startSpecCreation(
              specData.specId,
              project.path,
              specData.taskDescription,
              specData.specDir,
              specData.metadata
            );
          }

          imported++;
        } catch (err) {
          failed++;
          errors.push(
            `Failed to import #${issueNumber}: ${err instanceof Error ? err.message : 'Unknown error'}`
          );
        }
      }

      return {
        success: true,
        data: {
          success: failed === 0,
          imported,
          failed,
          errors: errors.length > 0 ? errors : undefined,
          tasks
        }
      };
    }
  );
}

/**
 * Register all import-related handlers
 */
export function registerImportHandlers(agentManager: AgentManager): void {
  registerImportIssues(agentManager);
}

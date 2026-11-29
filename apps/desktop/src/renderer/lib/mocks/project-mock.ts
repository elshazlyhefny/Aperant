/**
 * Mock implementation for project operations
 */

import { DEFAULT_PROJECT_SETTINGS } from '../../../shared/constants';
import type { IPCResult, ProjectReadinessReport } from '../../../shared/types';
import { mockProjects } from './mock-data';

export const projectMock = {
  addProject: async (projectPath: string) => ({
    success: true,
    data: {
      id: `mock-${Date.now()}`,
      name: projectPath.split('/').pop() || 'new-project',
      path: projectPath,
      autoBuildPath: `${projectPath}/auto-claude`,
      settings: DEFAULT_PROJECT_SETTINGS,
      createdAt: new Date(),
      updatedAt: new Date()
    }
  }),

  removeProject: async () => ({ success: true }),

  getProjects: async () => ({
    success: true,
    data: mockProjects
  }),

  updateProjectSettings: async () => ({ success: true }),

  initializeProject: async () => ({
    success: true,
    data: { success: true, version: '1.0.0', wasUpdate: false }
  }),

  checkProjectVersion: async () => ({
    success: true,
    data: {
      isInitialized: true,
      currentVersion: '1.0.0',
      sourceVersion: '1.0.0',
      updateAvailable: false
    }
  }),

  // Tab state operations (persisted in main process)
  getTabState: async () => ({
    success: true,
    data: {
      openProjectIds: [],
      activeProjectId: null,
      tabOrder: []
    }
  }),

  saveTabState: async () => ({ success: true }),

  // Kanban Preferences
  getKanbanPreferences: async () => ({ success: true, data: null }),
  saveKanbanPreferences: async () => ({ success: true }),

  // Dialog operations
  selectDirectory: async () => {
    return prompt('Enter project path (browser mock):', '/Users/demo/projects/new-project');
  },

  createProjectFolder: async (_location: string, name: string, initGit: boolean) => ({
    success: true,
    data: {
      path: `/Users/demo/projects/${name}`,
      name,
      gitInitialized: initGit
    }
  }),

  getDefaultProjectLocation: async () => '/Users/demo/projects',

  // File explorer operations
  listDirectory: async () => ({
    success: true,
    data: []
  }),

  readFile: async () => ({
    success: true,
    data: ''
  }),

  // Git operations
  onGitBranchesUpdated: () => () => {},

  getGitBranches: async () => ({
    success: true,
    data: ['main', 'develop', 'feature/test']
  }),

  getGitBranchesWithInfo: async () => ({
    success: true,
    data: [
      { name: 'main', type: 'local' as const, displayName: 'main', isCurrent: true },
      { name: 'develop', type: 'local' as const, displayName: 'develop', isCurrent: false },
      { name: 'feature/test', type: 'local' as const, displayName: 'feature/test', isCurrent: false },
      { name: 'origin/main', type: 'remote' as const, displayName: 'origin/main', isCurrent: false },
      { name: 'origin/develop', type: 'remote' as const, displayName: 'origin/develop', isCurrent: false }
    ]
  }),

  getCurrentGitBranch: async () => ({
    success: true,
    data: 'main'
  }),

  detectMainBranch: async () => ({
    success: true,
    data: 'main'
  }),

  checkGitStatus: async () => ({
    success: true,
    data: {
      isGitRepo: true,
      hasCommits: true,
      currentBranch: 'main'
    }
  }),

  initializeGit: async () => ({
    success: true,
    data: { success: true }
  }),

  getSandboxAvailability: async () => ({
    success: true,
    data: { state: 'available' as const, tool: 'bwrap' as const, installHint: null }
  }),

  // zeenha fork: plausible read-only readiness report for browser previews.
  checkProjectReadiness: async (projectId: string): Promise<IPCResult<ProjectReadinessReport>> => ({
    success: true,
    data: {
      version: 1,
      projectId,
      ready: true,
      checkedAt: Date.now(),
      checks: [
        { code: 'git.repository', status: 'valid', blocking: false, messageKey: 'gitRepository' },
        { code: 'git.commit', status: 'valid', blocking: false, messageKey: 'gitCommit' },
        {
          code: 'git.base_ref', status: 'valid', blocking: false, messageKey: 'baseRefFound',
          params: { base: 'main', ref: 'main', source: 'detected' }
        },
        ...(['spec', 'planning', 'coding', 'qa'] as const).map((phase) => ({
          code: `credentials.${phase}` as const, status: 'unverified' as const, blocking: false,
          messageKey: 'credentialsOauthUnverified',
          params: { phase, provider: 'anthropic', account: 'Claude', source: 'legacy' }
        })),
        { code: 'credentials.remote', status: 'unverified', blocking: false, messageKey: 'remoteNotVerified' },
        { code: 'sandbox.mode', status: 'not_applicable', blocking: false, messageKey: 'sandboxOff' }
      ]
    }
  })
};

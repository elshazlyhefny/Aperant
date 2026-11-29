/**
 * Project readiness IPC handler.
 *
 * zeenha fork: runs the read-only readiness check for one project. It only reads
 * the project store and settings.json (no migration, merge or write) and never
 * touches agents, queues, workers or provider credentials beyond checking that
 * they are present locally.
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants';
import type { IPCResult } from '../../shared/types';
import type { ReadinessReport } from '../../shared/types/readiness';
import { runProjectReadiness } from '../project-readiness';
import { projectStore } from '../project-store';
import { readSettingsFile } from '../settings-utils';

export function registerReadinessHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.PROJECT_READINESS_CHECK,
    async (_event, projectId: unknown): Promise<IPCResult<ReadinessReport>> => {
      try {
        const project = typeof projectId === 'string' ? projectStore.getProject(projectId) : undefined;
        if (!project) return { success: false, error: 'Project not found' };
        // Read-only: no migration, merge or write. Undefined when the file is missing or unreadable.
        const settings = readSettingsFile();
        return { success: true, data: runProjectReadiness({ project, settings }) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
}

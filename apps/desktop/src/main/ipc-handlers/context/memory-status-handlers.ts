import { ipcMain } from 'electron';
import type { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '../../../shared/constants';
import type { IPCResult, MemorySystemStatus, OllamaContainerStatus } from '../../../shared/types';
import { projectStore } from '../../project-store';
import { readSettingsFile } from '../../settings-utils';
import {
  getMemoryRetrievalDiagnostics,
  getMemoryService,
  isAgentMemoryEnabled,
} from './memory-service-factory';
import { getMemoryClient, getMemoryDbPath } from '../../ai/memory/db';
import { getOllamaContainerStatus, startOllamaContainer } from '../../ollama-container';

/**
 * zeenha fork: live memories stored for one project, for the Memory settings
 * page. Undefined when the count cannot be read; the page then omits it.
 */
async function countProjectMemories(projectId: string): Promise<number | undefined> {
  try {
    const db = await getMemoryClient();
    const result = await db.execute({
      sql: 'SELECT COUNT(*) AS n FROM memories WHERE project_id = ? AND deprecated = 0',
      args: [projectId],
    });
    return Number(result.rows[0]?.n ?? 0);
  } catch {
    return undefined;
  }
}

/**
 * zeenha fork: report cached retrieval diagnostics without starting memory unless asked.
 * Once initialized, include the DB path and (if requested) the project's live memory count.
 */
export async function buildMemoryStatus(
  projectId?: string,
  options?: { detect?: boolean }
): Promise<MemorySystemStatus> {
  const legacySelection = readSettingsFile()?.memoryEmbeddingProvider === 'openrouter'
    ? { legacyEmbeddingSelection: 'openrouter' as const }
    : {};

  if (!isAgentMemoryEnabled()) {
    return { enabled: false, available: false, retrievalMode: 'disabled', ...legacySelection };
  }

  if (options?.detect === true) {
    await getMemoryService().catch(() => undefined);
  }

  const diagnostics = getMemoryRetrievalDiagnostics();
  if (!diagnostics) {
    return { enabled: true, available: false, retrievalMode: 'not_detected', ...legacySelection };
  }
  if (diagnostics.reason === 'init_failed') {
    return {
      enabled: true,
      available: false,
      retrievalMode: 'not_detected',
      retrievalReason: 'init_failed',
      reason: 'init_failed',
      ...legacySelection,
    };
  }

  const { mode, reason, hostedService, provider } = diagnostics;
  const projectMemoryCount = projectId ? await countProjectMemories(projectId) : undefined;
  return {
    enabled: true,
    available: true,
    retrievalMode: mode,
    ...(reason !== undefined && { retrievalReason: reason, reason }),
    ...(hostedService !== undefined && { hostedService }),
    ...(provider !== undefined && { embeddingProvider: provider }),
    dbPath: await getMemoryDbPath(),
    ...(projectMemoryCount !== undefined && { projectMemoryCount }),
    ...legacySelection,
  };
}

/**
 * Register memory status handlers
 */
export function registerMemoryStatusHandlers(
  _getMainWindow: () => BrowserWindow | null
): void {
  ipcMain.handle(
    IPC_CHANNELS.CONTEXT_MEMORY_STATUS,
    async (_event, projectId: string, options?: { detect?: boolean }): Promise<IPCResult<MemorySystemStatus>> => {
      const project = projectId ? projectStore.getProject(projectId) : null;
      if (projectId && !project) {
        return { success: false, error: 'Project not found' };
      }

      try {
        const memoryStatus = await buildMemoryStatus(project?.id, { detect: options?.detect === true });
        return { success: true, data: memoryStatus };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to check memory status',
        };
      }
    }
  );

  // zeenha fork: the Memory page's Ollama panel. No arguments: the container
  // name is fixed in ollama-container.ts.
  ipcMain.handle(
    IPC_CHANNELS.OLLAMA_CONTAINER_STATUS,
    async (): Promise<IPCResult<OllamaContainerStatus>> => {
      try {
        return { success: true, data: await getOllamaContainerStatus() };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Failed to read the Ollama container' };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.OLLAMA_CONTAINER_START,
    async (): Promise<IPCResult<OllamaContainerStatus>> => {
      try {
        return { success: true, data: await startOllamaContainer() };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Failed to start the Ollama container' };
      }
    }
  );
}

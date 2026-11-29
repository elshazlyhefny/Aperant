import path from 'node:path';
import { ipcMain } from 'electron';
import { getSpecsDir, IPC_CHANNELS } from '../../../shared/constants';
import type { IPCResult } from '../../../shared/types';
import type { TaskVerificationEvidenceView } from '../../../shared/types/verification-evidence';
import { resolveVerificationView } from '../../ai/orchestration/verification-facts';
import { resolveTaskBaseBranchAsync } from '../../base-branch';
import { projectStore } from '../../project-store';
import { ensureAbsolutePath } from '../../utils/path-helpers';
import { isValidTaskId } from '../../utils/spec-path-helpers';
import { findTaskWorktree } from '../../worktree-paths';

/** zeenha fork: share the read-only verification evidence view with Human Review. */
export function registerTaskVerificationEvidenceHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.TASK_VERIFICATION_EVIDENCE_GET,
    async (_, projectId: string, specId: string): Promise<IPCResult<TaskVerificationEvidenceView>> => {
      if (typeof projectId !== 'string' || !projectId.trim() || !isValidTaskId(specId)) {
        return { success: false, error: 'Invalid task' };
      }

      try {
        const project = projectStore.getProject(projectId);
        if (!project) return { success: false, error: 'Project not found' };

        const { path: projectPath, autoBuildPath, settings } = project;
        const specsDir = getSpecsDir(autoBuildPath);
        const mainSpecDir = path.join(ensureAbsolutePath(projectPath), specsDir, specId);
        const worktree = findTaskWorktree(projectPath, specId);
        const baseBranch = await resolveTaskBaseBranchAsync({
          project: { path: projectPath, autoBuildPath, settings },
          specId,
        });

        return {
          success: true,
          data: await resolveVerificationView({
            mainSpecDir,
            worktreeSpecDir: worktree ? path.join(worktree, specsDir, specId) : undefined,
            taskDir: worktree ?? projectPath,
            projectPath,
            baseBranch,
          }),
        };
      } catch {
        return { success: false, error: 'Could not read verification evidence' };
      }
    }
  );
}

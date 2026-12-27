/**
 * zeenha fork: the question a stopped task is waiting on. Reads both plans: the
 * worktree's is the one the agents write, the main one is all there is before a
 * worktree exists. The answers are always saved in the main spec folder.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { AUTO_BUILD_PATHS } from '../../../shared/constants';
import { openDecision, type OwnerDecisionRequest } from '../../../shared/utils/owner-decision';
import { safeParseJson } from '../../utils/json-repair';

function readJson(file: string): unknown {
  try {
    return safeParseJson(readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

/** `specDirs` is taskSpecDirs(): the main project's folder first, then the worktree's. */
export function findOpenTaskDecision(specDirs: string[]): OwnerDecisionRequest | null {
  const metadata = readJson(path.join(specDirs[0], 'task_metadata.json'));
  for (const dir of [...specDirs].reverse()) {
    const open = openDecision(readJson(path.join(dir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN)), metadata);
    if (open) return open;
  }
  return null;
}

/**
 * zeenha fork: stops a build on a question only the user can answer, and hands
 * the answer to the agents. See shared/utils/owner-decision.ts for why.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  openDecision,
  type OwnerDecisionRequest,
  readDecisionRequest,
  readOwnerDecisions,
} from '../../../shared/utils/owner-decision';
import { safeParseJson } from '../../utils/json-repair';

const DECISIONS_HEADING = '## Owner Decisions';

async function readJson(dir: string, file: string): Promise<unknown> {
  try {
    return safeParseJson(await readFile(join(dir, file), 'utf-8'));
  } catch {
    return null;
  }
}

export async function readDecisionRequestFrom(specDir: string): Promise<OwnerDecisionRequest | null> {
  return readDecisionRequest(await readJson(specDir, 'implementation_plan.json'));
}

/** `mainSpecDir` is this task's folder in the main project, where the app saves the answers. */
export async function findOpenDecision(specDir: string, mainSpecDir = specDir): Promise<OwnerDecisionRequest | null> {
  return openDecision(
    await readJson(specDir, 'implementation_plan.json'),
    await readJson(mainSpecDir, 'task_metadata.json'),
  );
}

/**
 * Writes the user's answers into spec.md, which the planner, coder and QA all
 * read. Both copies are written, because a new plan can start from either.
 */
export async function recordDecisionsInSpec(specDir: string, mainSpecDir = specDir): Promise<void> {
  const decisions = readOwnerDecisions(await readJson(mainSpecDir, 'task_metadata.json'));
  if (decisions.length === 0) return;
  for (const dir of new Set([specDir, mainSpecDir])) {
    const file = join(dir, 'spec.md');
    try {
      const spec = await readFile(file, 'utf-8');
      const missing = decisions
        .map((d) => `- **Question:** ${d.question}\n  **The owner's answer:** ${d.answer}`)
        .filter((entry) => !spec.includes(entry));
      if (missing.length === 0) continue;
      const heading = spec.includes(DECISIONS_HEADING)
        ? ''
        : `${DECISIONS_HEADING}\n\nThe user gave these answers in the app. They are final and replace any text above that ` +
          'says a decision is still open.\n\n';
      await writeFile(file, `${spec.trimEnd()}\n\n${heading}${missing.join('\n')}\n`);
    } catch {
      // No spec.md in this folder: the other copy still carries the answer.
    }
  }
}

export function decisionNeededMessage(request: OwnerDecisionRequest): string {
  const options = request.options.map((o) => o.value).join(' / ');
  return `Waiting for your decision: ${request.question}${options ? ` (${options})` : ''} ` +
    'Open the task and answer it to continue.';
}

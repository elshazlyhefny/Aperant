/**
 * zeenha fork: turn the known issues QA approved with into backlog tasks.
 *
 * The reviewer used to list them in qa_report.md only. The pull request text
 * repeated them as "Known minor issue (follow-up)" and nobody picked them up
 * after the merge. The reviewer now writes them to `qa_signoff.follow_ups`, and
 * each one becomes a task here. The tasks are not started: they wait in the
 * backlog, and depend on the reviewed task because they describe its code.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { AUTO_BUILD_PATHS, getSpecsDir } from '../../../shared/constants';
import type { Project, Task, TaskMetadata } from '../../../shared/types';
import { DUPLICATE_THRESHOLD, DuplicateDetector } from '../../ai/runners/github/duplicate-detector';
import { type QAFollowUp, readQAFollowUps } from '../../ai/schema/qa-signoff';
import { appLogPort } from '../../log-port';
import { projectStore } from '../../project-store';
import { safeParseJson } from '../../utils/json-repair';
import { findTaskWorktree } from '../../worktree-paths';
import { createTaskSpec } from './create-task';
import { getPlanPath } from './plan-file-utils';

/** The approving review is in the worktree's plan; a task without one has only the main plan. */
function readFollowUps(project: Project, task: Task): QAFollowUp[] {
  const worktree = findTaskWorktree(project.path, task.specId);
  const plans = [
    ...(worktree
      ? [path.join(worktree, getSpecsDir(project.autoBuildPath), task.specId, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN)]
      : []),
    getPlanPath(project, task),
  ];
  for (const file of plans) {
    try {
      const signoff = safeParseJson<{ qa_signoff?: unknown }>(readFileSync(file, 'utf-8'))?.qa_signoff;
      if (signoff) return readQAFollowUps(signoff);
    } catch {
      // Missing or unreadable: try the next copy.
    }
  }
  return [];
}

export function buildFollowUpDescription(followUp: QAFollowUp, parent: Pick<Task, 'specId' | 'title'>): string {
  const parts = [followUp.description];
  if (followUp.location) parts.push(`## Location\n${followUp.location}`);
  if (followUp.suggestedFix) parts.push(`## Suggested fix\n${followUp.suggestedFix}`);
  parts.push(
    `## Origin\nFound by QA while reviewing task ${parent.specId} (${parent.title}), which was approved without fixing it. ` +
      'Check that it still happens before changing anything.',
  );
  return parts.join('\n\n');
}

/** `src/a.ts:12-20` -> `src/a.ts`; free text ("the cart page") gives nothing. */
function locationFile(location: string | undefined): string[] {
  const file = location?.replace(/`/g, '').trim().match(/^(\S+?\.\w+)(?::[\d,:-]+)?$/)?.[1];
  return file ? [file] : [];
}

const normalizeTitle = (title: string) => title.toLowerCase().replace(/\s+/g, ' ').trim();

/** Whether a task already covers the follow-up: the same one from an earlier review, or a near-identical task. */
function isKnown(followUp: QAFollowUp, parent: Task, tasks: readonly Task[], detector: DuplicateDetector): boolean {
  const title = normalizeTitle(followUp.title);
  if (tasks.some((t) => t.metadata?.followUpOf === parent.specId && normalizeTitle(t.title) === title)) return true;
  const others = tasks
    .filter((t) => t.id !== parent.id)
    .map((t) => ({ title: t.title, body: t.description }));
  return detector.findMostSimilar(
    { title: followUp.title, body: followUp.description }, others, DUPLICATE_THRESHOLD, { ignoreEmptyEntities: true },
  ) !== null;
}

// One at a time, so two tasks finishing together compare against each other's follow-ups.
let chain: Promise<unknown> = Promise.resolve();

/** Create the missing follow-up tasks of a task QA approved. Returns the new task ids. */
export function createFollowUpTasks(project: Project, task: Task): Promise<string[]> {
  const run = chain.then(() => createMissing(project, task));
  chain = run.catch(() => undefined);
  return run;
}

async function createMissing(project: Project, task: Task): Promise<string[]> {
  const followUps = readFollowUps(project, task);
  const detector = new DuplicateDetector();
  const created: string[] = [];
  for (const followUp of followUps) {
    // Read again each time: createTaskSpec adds to the list.
    if (isKnown(followUp, task, projectStore.getTasks(project.id), detector)) {
      appLogPort.info(`[QA follow-ups] ${task.specId}: "${followUp.title}" is already a task; skipped`);
      continue;
    }
    const affectedFiles = locationFile(followUp.location);
    const metadata: TaskMetadata = {
      sourceType: 'follow_up',
      followUpOf: task.specId,
      category: 'bug_fix',
      taskDependencies: [task.id],
      ...(affectedFiles.length > 0 ? { affectedFiles } : {}),
      ...(task.metadata?.baseBranch ? { baseBranch: task.metadata.baseBranch } : {}),
    };
    const result = await createTaskSpec(project.id, followUp.title, buildFollowUpDescription(followUp, task), metadata);
    if (result.success && result.data) {
      created.push(result.data.id);
    } else {
      appLogPort.error(`[QA follow-ups] ${task.specId}: could not create "${followUp.title}": ${result.error ?? 'unknown error'}`);
    }
  }
  return created;
}

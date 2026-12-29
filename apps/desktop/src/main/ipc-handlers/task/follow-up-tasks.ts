/**
 * zeenha fork: turn the known issues QA approved with into backlog tasks.
 *
 * The reviewer used to list them in qa_report.md only. The pull request text
 * repeated them as "Known minor issue (follow-up)" and nobody picked them up
 * after the merge. The reviewer now writes them to `qa_signoff.follow_ups`, and
 * each one becomes a task here, which depends on the reviewed task because it
 * describes its code.
 *
 * 34 reviewed tasks once left 46 follow-ups, a third of them one-line comment
 * fixes, each needing its own build, review and merge. So the reviewer's `kind`
 * decides where a follow-up goes:
 *   - cleanup: added to one shared task instead of a task each
 *   - bug: queued when the project's `autoQueueFollowUps` is on
 *   - decision, or no kind: waits in the backlog for a person
 *
 * 24 later tasks still left 52 follow-ups, because every bug and decision was a
 * task of its own. Four deadlocks in one refund path became four builds that
 * would change the same files. So those of one review share a task per kind, and
 * one that names a file (or describes a problem) of a follow-up nobody has
 * started joins that task. Joining also takes the place of guessing whether two
 * reports are the same: a repeat ends up next to the original, and nothing is lost.
 *
 * A follow-up's own review reports follow-ups too. Beyond MAX_AUTO_DEPTH they
 * wait for a person, so the chain cannot keep itself going.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { AUTO_BUILD_PATHS, getSpecsDir } from '../../../shared/constants';
import type { Project, Task, TaskMetadata } from '../../../shared/types';
import { DUPLICATE_THRESHOLD, DuplicateDetector } from '../../ai/runners/github/duplicate-detector';
import { filesInText, isSharedFile } from '../../../shared/utils/file-overlap';
import { type QAFollowUp, readQAFollowUps } from '../../ai/schema/qa-signoff';
import { readProjectRepoConfig } from '../../ai/worktree/project-repo-config';
import { findDisabledArea } from '../../disabled-areas';
import { appLogPort } from '../../log-port';
import { projectStore } from '../../project-store';
import { safeParseJson } from '../../utils/json-repair';
import { findTaskWorktree } from '../../worktree-paths';
import { writeFileAtomicSync } from '../../utils/atomic-file';
import { createTaskSpec } from './create-task';
import { getPlanPath, persistPlanStatus } from './plan-file-utils';

const MAX_AUTO_DEPTH = 2;
const MAX_BUNDLE_ITEMS = 10;
/** Bugs and decisions need more work each than cleanups, and all of a task lands in one pull request. */
const MAX_GROUP_ITEMS = 5;
/**
 * Body similarity from which a follow-up joins an open one that names other files.
 * Too low to skip it as a repeat: over 122 real follow-ups, repeats and different
 * issues both score 0.45 to 0.6.
 */
const RELATED_BODY_SCORE = 0.45;
const BUNDLE_TITLE = 'Clean up comments, docs and tests noted by QA reviews';
const BUNDLE_INTRO = 'Small cleanups that QA reviews reported and approved without fixing. Behaviour must not change. ' +
  'Check that each one still applies before changing anything.';
const GROUP_INTRO = 'Issues that one QA review found and approved without fixing. ' +
  'Check that each one still happens before changing anything, and leave out one that does not.';
const ITEM_HEADING = /^## \d+\. /gm;
const MORE_SUFFIX = / \(\+\d+ more\)$/;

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

const normalizeTitle = (title: string) => title.toLowerCase().replace(/\s+/g, ' ').trim();

// zeenha fork: two reviews word the same issue differently, so whole-text similarity
// stays far below DUPLICATE_THRESHOLD: one failing test became six tasks. Between
// follow-ups, a similar description that names the same code is the same issue. Over
// the 44 follow-ups that showed this, repeats scored 0.65 or more and others 0.39 or less.
const SAME_ISSUE_BODY_SCORE = 0.6;
const SAME_ISSUE_SHARED_NAMES = 2;

/** The issue itself, without the sections buildFollowUpDescription adds. */
const issueText = (description: string) => description.split(/\n\n## (?:Location|Suggested fix|Origin)\n/)[0];

interface Issue { title: string; body: string }

/** The issues a task describes: one, or several when follow-ups were collected in it. */
function issuesOf(task: Pick<Task, 'title' | 'description' | 'metadata'>): Issue[] {
  const single = (text: string) => ({ title: task.title.replace(MORE_SUFFIX, ''), body: text });
  if (task.metadata?.sourceType !== 'follow_up') return [single(task.description)];
  const [head, ...items] = task.description.split(/^## \d+\. /m);
  const listed = items.map((item) => {
    const [title, ...rest] = item.split('\n');
    return { title: title.trim(), body: rest.join('\n').split(/\n\n(?:Location: |Suggested fix: |Found while reviewing )/)[0].trim() };
  });
  // The text before the first number is an introduction, or the first issue when others joined it later.
  const intro = head.startsWith(BUNDLE_INTRO) || head.startsWith(GROUP_INTRO);
  return intro ? listed : [single(issueText(head)), ...listed];
}

/** Identifiers and file names in a text: closeShift, outbox_pending, Foo::bar, scripts/test.sh. */
function codeNames(value: string): Set<string> {
  const words = value.match(/[A-Za-z_$][\w$]*(?:(?:::|->|[./-])[A-Za-z_$][\w$]*)*/g) ?? [];
  return new Set(words.filter((w) => w.length > 5 && /[a-z][A-Z]|_|::|\.[a-z]/.test(w)).map((w) => w.toLowerCase()));
}

/** An open follow-up of any task that reports the same issue in other words. */
function findSameIssue(followUp: QAFollowUp, tasks: readonly Task[], detector: DuplicateDetector): Task | undefined {
  const names = codeNames(`${followUp.title} ${followUp.description}`);
  return tasks.find((t) =>
    t.metadata?.sourceType === 'follow_up' && t.status !== 'done' && issuesOf(t).some((issue) => {
      const shared = [...codeNames(`${issue.title} ${issue.body}`)].filter((name) => names.has(name));
      return shared.length >= SAME_ISSUE_SHARED_NAMES && bodyScore(followUp, issue, detector) >= SAME_ISSUE_BODY_SCORE;
    }));
}

function bodyScore(followUp: QAFollowUp, issue: Issue, detector: DuplicateDetector): number {
  return detector.compareTexts({ title: followUp.title, body: followUp.description }, issue, { ignoreEmptyEntities: true }).bodyScore;
}

/** Whether the task holds follow-ups of this reviewed task: its own, or ones that joined it. */
const comesFrom = (t: Task, parent: Task): boolean =>
  t.metadata?.followUpOf === parent.specId ||
  (t.metadata?.sourceType === 'follow_up' && (t.metadata.taskDependencies ?? []).includes(parent.id));

/** Whether a task already covers the follow-up: the same one from an earlier review, or a near-identical task. */
function isKnown(followUp: QAFollowUp, parent: Task, tasks: readonly Task[], detector: DuplicateDetector): boolean {
  const title = normalizeTitle(followUp.title);
  if (tasks.some((t) => comesFrom(t, parent) && issuesOf(t).some((issue) => normalizeTitle(issue.title) === title))) return true;
  const others = tasks
    .filter((t) => t.id !== parent.id)
    .flatMap((t) => [{ title: t.title, body: t.description }, ...issuesOf(t)]);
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

const followUpDepth = (parent: Task): number =>
  (parent.metadata?.followUpDepth ?? (parent.metadata?.sourceType === 'follow_up' ? 1 : 0)) + 1;

function bundleItem(followUp: QAFollowUp, parent: Task, index: number): string {
  const lines = [`## ${index}. ${followUp.title}`, followUp.description];
  if (followUp.location) lines.push(`Location: ${followUp.location}`);
  if (followUp.suggestedFix) lines.push(`Suggested fix: ${followUp.suggestedFix}`);
  lines.push(`Found while reviewing ${parent.specId}.`);
  return lines.join('\n\n');
}

/** A cleanup task nobody has started or queued yet, on the same base branch and with room left. */
function findOpenBundle(parent: Task, tasks: readonly Task[]): Task | undefined {
  return tasks.find(
    (t) =>
      t.metadata?.followUpBundle &&
      t.status === 'backlog' &&
      !t.metadata.archivedAt &&
      t.metadata.baseBranch === parent.metadata?.baseBranch &&
      (t.description.match(ITEM_HEADING)?.length ?? 0) < MAX_BUNDLE_ITEMS,
  );
}

/** Files that show two follow-ups are about the same code; a guide or a translation file does not. */
const codeFiles = (followUp: QAFollowUp): string[] => filesInText(followUp.location).filter((f) => !isSharedFile(f));

/** A follow-up of the same kind that nobody has started or queued, about the same code or problem, with room left. */
function findRelatedTask(
  followUp: QAFollowUp, parent: Task, tasks: readonly Task[], detector: DuplicateDetector,
): Task | undefined {
  const files = codeFiles(followUp);
  const open = tasks.filter(
    (t) =>
      t.metadata?.followUpKind === groupKind(followUp) &&
      t.status === 'backlog' &&
      !t.metadata.archivedAt &&
      (t.subtasks ?? []).length === 0 &&
      t.metadata.baseBranch === parent.metadata?.baseBranch &&
      // The reviewed task waits for it, so it cannot wait for the reviewed task as well.
      !(parent.metadata?.taskDependencies ?? []).includes(t.id) &&
      issuesOf(t).length < MAX_GROUP_ITEMS,
  );
  return open.find((t) => files.some((f) => t.metadata?.affectedFiles?.includes(f)))
    ?? open.find((t) => issuesOf(t).some((issue) => bodyScore(followUp, issue, detector) >= RELATED_BODY_SCORE));
}

const groupKind = (followUp: QAFollowUp): 'bug' | 'decision' => (followUp.kind === 'bug' ? 'bug' : 'decision');

/** Add a follow-up to an open task. False when its files could not be read or it has left the backlog. */
function addToTask(project: Project, target: Task, followUp: QAFollowUp, parent: Task): boolean {
  const planPath = getPlanPath(project, target);
  const dir = path.dirname(planPath);
  const files = [planPath, path.join(dir, AUTO_BUILD_PATHS.REQUIREMENTS), path.join(dir, 'task_metadata.json')];
  try {
    const [plan, requirements, metadata] = files.map((f) => JSON.parse(readFileSync(f, 'utf-8')) as Record<string, unknown>);
    // The list can be a moment old; the file says whether the task has been queued since.
    if (plan.status !== 'pending' && plan.status !== 'backlog') return false;
    const description = String(plan.description ?? '');
    const count = issuesOf({ title: target.title, description, metadata: target.metadata }).length + 1;
    const next = `${description}\n\n${bundleItem(followUp, parent, count)}`;
    plan.description = next;
    plan.updated_at = new Date().toISOString();
    requirements.task_description = next;
    metadata.taskDependencies = [...new Set([...((metadata.taskDependencies as string[] | undefined) ?? []), parent.id])];
    if (!target.metadata?.followUpBundle) {
      plan.feature = groupTitle(String(plan.feature ?? target.title), count);
      const affected = [...new Set([...((metadata.affectedFiles as string[] | undefined) ?? []), ...filesInText(followUp.location)])];
      if (affected.length > 0) metadata.affectedFiles = affected;
    }
    [plan, requirements, metadata].forEach((content, i) => {
      writeFileAtomicSync(files[i], JSON.stringify(content, null, 2));
    });
    projectStore.invalidateTasksCache(project.id);
    return true;
  } catch (error) {
    appLogPort.error(`[QA follow-ups] Could not add to ${target.specId}:`, error);
    return false;
  }
}

/** "Fix the refund lock order" with two more issues -> "Fix the refund lock order (+2 more)". */
const groupTitle = (title: string, count: number): string =>
  count > 1 ? `${title.replace(MORE_SUFFIX, '')} (+${count - 1} more)` : title;

async function createMissing(project: Project, task: Task): Promise<string[]> {
  const detector = new DuplicateDetector();
  const created: string[] = [];
  // Entries of one review are separate issues by the reviewer's own account, so the
  // looser check compares only with what was there before this review.
  const before = [...projectStore.getTasks(project.id)];
  const groups: Record<'bug' | 'decision', QAFollowUp[]> = { bug: [], decision: [] };

  const { disabledAreas } = readProjectRepoConfig(project.path);

  for (const followUp of readFollowUps(project, task)) {
    // zeenha fork: nobody asked for work on an area the repository switched off.
    const area = findDisabledArea({ title: followUp.title, files: filesInText(followUp.location) }, disabledAreas);
    if (area) {
      appLogPort.info(`[QA follow-ups] ${task.specId}: "${followUp.title}" is about a disabled area (${area.name}); skipped`);
      continue;
    }
    // Read again each time: this loop adds to the list.
    const tasks = projectStore.getTasks(project.id);
    const same = findSameIssue(followUp, before, detector);
    if (same) {
      appLogPort.info(`[QA follow-ups] ${task.specId}: "${followUp.title}" is the same issue as ${same.specId}; skipped`);
      continue;
    }
    if (isKnown(followUp, task, tasks, detector)) {
      appLogPort.info(`[QA follow-ups] ${task.specId}: "${followUp.title}" is already a task; skipped`);
      continue;
    }
    const cleanup = followUp.kind === 'cleanup';
    const open = cleanup ? findOpenBundle(task, tasks) : findRelatedTask(followUp, task, tasks, detector);
    if (open && addToTask(project, open, followUp, task)) {
      appLogPort.info(`[QA follow-ups] ${task.specId}: "${followUp.title}" added to ${open.specId}`);
    } else if (cleanup) {
      const id = await createFollowUp(project, task, [followUp]);
      if (id) created.push(id);
    } else {
      groups[groupKind(followUp)].push(followUp);
    }
  }

  for (const followUps of Object.values(groups)) {
    for (let i = 0; i < followUps.length; i += MAX_GROUP_ITEMS) {
      const id = await createFollowUp(project, task, followUps.slice(i, i + MAX_GROUP_ITEMS));
      if (id) created.push(id);
    }
  }
  return created;
}

/** One task for follow-ups of the same kind. Returns its id, or null when it could not be created. */
async function createFollowUp(project: Project, task: Task, followUps: QAFollowUp[]): Promise<string | null> {
  const [first] = followUps;
  const cleanup = first.kind === 'cleanup';
  const depth = followUpDepth(task);
  const affectedFiles = cleanup ? [] : [...new Set(followUps.flatMap((f) => filesInText(f.location)))];
  const metadata: TaskMetadata = {
    sourceType: 'follow_up',
    followUpOf: task.specId,
    followUpDepth: depth,
    ...(cleanup ? { followUpBundle: true } : { followUpKind: groupKind(first) }),
    category: cleanup ? 'documentation' : 'bug_fix',
    taskDependencies: [task.id],
    ...(affectedFiles.length > 0 ? { affectedFiles } : {}),
    ...(task.metadata?.baseBranch ? { baseBranch: task.metadata.baseBranch } : {}),
  };
  const items = followUps.map((f, i) => bundleItem(f, task, i + 1)).join('\n\n');
  const title = cleanup ? BUNDLE_TITLE : groupTitle(first.title, followUps.length);
  const description = cleanup || followUps.length > 1
    ? `${cleanup ? BUNDLE_INTRO : GROUP_INTRO}\n\n${items}`
    : buildFollowUpDescription(first, task);
  const result = await createTaskSpec(project.id, title, description, metadata);
  if (!result.success || !result.data) {
    appLogPort.error(`[QA follow-ups] ${task.specId}: could not create "${title}": ${result.error ?? 'unknown error'}`);
    return null;
  }
  if (first.kind === 'bug' && depth <= MAX_AUTO_DEPTH && project.settings?.autoQueueFollowUps) {
    await persistPlanStatus(getPlanPath(project, result.data), 'queue', project.id);
  }
  return result.data.id;
}

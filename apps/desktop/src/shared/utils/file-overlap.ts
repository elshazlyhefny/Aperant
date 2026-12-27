/**
 * zeenha fork: spotting parallel tasks that plan to change the same files.
 *
 * Two tasks that run at once and edit the same file produce merge conflicts
 * later. Each task's planned files are the union of its subtasks' file lists and
 * the files its idea named (metadata.affectedFiles), which are known before
 * planning. The queue also uses this rule to keep such tasks apart. A task with no known planned files is "unknown" and never overlaps with
 * anything, so the warning only fires on real evidence.
 *
 * Pure functions only, so the renderer and the main process share one rule.
 *
 * User-facing description: guides/task-dependencies.md ('Planned file overlap
 * warnings'). Update the guide when the compared statuses, the file sources or
 * FINISHED_TASK_STATUSES change.
 */
import type { Task, TaskStatus } from '../types';

export interface TaskFileOverlap {
  taskId: string;
  title: string;
  /** Planned files both tasks share, sorted alphabetically. */
  files: string[];
}

/** Statuses in which a task is considered to have finished its coding work. */
export const FINISHED_TASK_STATUSES: readonly TaskStatus[] = ['human_review', 'done', 'pr_created'];

const OVERLAP_CANDIDATE_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'backlog',
  'queue',
  'in_progress',
  'ai_review',
  'human_review',
]);

export function normalizePlannedPath(path: string): string {
  let result = path.trim().replace(/\\/g, '/');
  while (result.startsWith('./')) result = result.slice(2).trimStart();
  return result;
}

/**
 * Deduped union of a plan subtask's files_to_modify and files_to_create.
 * Plans are written by an LLM, so anything that is not a string array is ignored.
 */
export function extractPlannedFiles(subtask: {
  files_to_modify?: unknown;
  files_to_create?: unknown;
}): string[] {
  const files = new Set<string>();
  for (const list of [subtask.files_to_modify, subtask.files_to_create]) {
    if (!Array.isArray(list)) continue;
    for (const file of list) {
      if (typeof file === 'string' && file.trim()) files.add(file);
    }
  }
  return [...files];
}

/**
 * One `metadata.affectedFiles` entry as a comparable path, or null when it does
 * not name a single file. Ideation agents annotate these by hand ("a.ts (new)",
 * "a.ts:12-30") and also list folders and globs. A shared folder is not evidence
 * that two tasks edit the same file, so those entries are dropped.
 */
function normalizeAffectedFile(entry: unknown): string | null {
  if (typeof entry !== 'string') return null;
  const path = normalizePlannedPath(entry.replace(/\s+\(.*$/, '')).replace(/:\d+(-\d+)?$/, '');
  const baseName = path.slice(path.lastIndexOf('/') + 1);
  return baseName.includes('.') && !path.includes('*') ? path : null;
}

/**
 * zeenha fork: the files a free text names, such as the `location` of a QA
 * follow-up: "a/b.php:10 (note), c/d.vue:3-5; e/f.ts". 18 of 52 follow-ups named
 * more than one file or added a note, so they had no known files and nothing
 * could tell that they overlapped. A name without a folder counts only when it
 * is the whole text.
 */
export function filesInText(text: string | undefined): string[] {
  if (!text) return [];
  const plain = text.replace(/`/g, ' ').trim();
  const whole = plain.match(/^(\S+?\.\w+)(?::[\d,:-]+)?$/)?.[1];
  const found = plain.match(/(?:[\w@.[\]-]+\/)+[\w@.[\]-]+\.[A-Za-z]\w*/g) ?? [];
  return [...new Set((whole ? [whole] : found).map(normalizePlannedPath))];
}

/**
 * Deduped, normalized union of every subtask's files and the idea's affected
 * files. Null ("unknown") when neither names a file.
 *
 * zeenha fork: ideation tasks have affectedFiles before they are planned. Tasks
 * 488 and 489 of one project both named the same page there and ran together.
 */
export function getPlannedFiles(task: Pick<Task, 'subtasks' | 'metadata'>): string[] | null {
  const files = new Set<string>();
  const affected = task.metadata?.affectedFiles;
  for (const entry of Array.isArray(affected) ? affected : []) {
    const normalized = normalizeAffectedFile(entry);
    if (normalized) files.add(normalized);
  }
  for (const subtask of task.subtasks ?? []) {
    for (const file of subtask.files ?? []) {
      if (typeof file !== 'string') continue;
      const normalized = normalizePlannedPath(file);
      if (normalized) files.add(normalized);
    }
  }
  return files.size > 0 ? [...files] : null;
}

export function isOverlapCandidate(task: Pick<Task, 'status' | 'metadata'>): boolean {
  if (task.metadata?.archivedAt) return false;
  return OVERLAP_CANDIDATE_STATUSES.has(task.status);
}

/**
 * For each task with at least one overlap, the other tasks it shares planned
 * files with. Tasks without overlaps have no entry.
 */
export function findFileOverlaps(tasks: readonly Task[]): Map<string, TaskFileOverlap[]> {
  const candidates: Array<{ task: Task; files: string[]; fileSet: Set<string> }> = [];
  for (const task of tasks) {
    if (!isOverlapCandidate(task)) continue;
    const files = getPlannedFiles(task);
    if (!files) continue;
    candidates.push({ task, files, fileSet: new Set(files) });
  }

  const result = new Map<string, TaskFileOverlap[]>();
  for (const a of candidates) {
    const overlaps: TaskFileOverlap[] = [];
    for (const b of candidates) {
      if (a.task.id === b.task.id || a.task.projectId !== b.task.projectId) continue;
      const shared = b.files.filter((f) => a.fileSet.has(f)).sort();
      if (shared.length > 0) {
        overlaps.push({ taskId: b.task.id, title: b.task.title, files: shared });
      }
    }
    if (overlaps.length > 0) {
      overlaps.sort((x, y) => x.title.localeCompare(y.title) || x.taskId.localeCompare(y.taskId));
      result.set(a.task.id, overlaps);
    }
  }
  return result;
}

/**
 * zeenha fork: the first of `running` that touches a file this task also plans to
 * change, or undefined when the task may start. The caller decides what counts as
 * running. Unknown files never block, and neither does a task whose user pressed
 * "Stop waiting" (metadata.allowFileOverlap).
 */
export function findRunningOverlap(task: Task, running: readonly Task[]): TaskFileOverlap | undefined {
  if (task.metadata?.allowFileOverlap) return undefined;
  const files = getPlannedFiles(task);
  if (!files) return undefined;
  const fileSet = new Set(files);
  for (const other of running) {
    if (other.id === task.id || other.projectId !== task.projectId) continue;
    const shared = (getPlannedFiles(other) ?? []).filter((f) => fileSet.has(f)).sort();
    if (shared.length > 0) return { taskId: other.id, title: other.title, files: shared };
  }
  return undefined;
}

/** Guides, translations, changelogs and lockfiles: shared by most tasks, and easy to merge. */
const SHARED_FILE = /\.(?:md|mdx|rst|txt|lock)$|(?:^|\/)(?:locales?|i18n|lang)\/.*\.json$|(?:^|\/)package-lock\.json$/i;

export const isSharedFile = (file: string): boolean => SHARED_FILE.test(file);

/** Built, but its code is not on the base branch yet, as far as the board knows. */
function isUnmergedWork(task: Task): boolean {
  if (task.metadata?.archivedAt || task.stagedInMainProject) return false;
  if (task.status === 'pr_created') return true;
  return task.status === 'human_review' && (task.reviewReason === 'completed' || task.reviewReason === 'qa_rejected');
}

/**
 * zeenha fork: the first finished but unmerged task that changed a file this task
 * also plans to change. This task would start from a base without that work, so
 * the two conflict at the merge. Of 24 reviewed tasks merged together, 5 merges
 * conflicted this way. The queue waits for the merge; "Stop waiting" lets the
 * task through, as in findRunningOverlap. Files most tasks share do not count:
 * one guide alone would have held half of those 24 tasks.
 */
export function findUnmergedOverlap(task: Task, tasks: readonly Task[]): TaskFileOverlap | undefined {
  const code = (t: Task) => (getPlannedFiles(t) ?? []).filter((f) => !isSharedFile(f));
  if (task.metadata?.allowFileOverlap) return undefined;
  const files = new Set(code(task));
  if (files.size === 0) return undefined;
  for (const other of tasks) {
    if (other.id === task.id || other.projectId !== task.projectId || !isUnmergedWork(other)) continue;
    const shared = code(other).filter((f) => files.has(f)).sort();
    if (shared.length > 0) return { taskId: other.id, title: other.title, files: shared };
  }
  return undefined;
}

/**
 * True while the task waits for the task named in metadata.holdUntilTaskId.
 * A blocker that is missing, archived or finished no longer holds the task.
 */
export function isHoldActive(task: Pick<Task, 'metadata'>, tasks: readonly Task[]): boolean {
  const blockerId = task.metadata?.holdUntilTaskId;
  if (!blockerId) return false;
  const blocker = tasks.find((t) => t.id === blockerId);
  if (!blocker || blocker.metadata?.archivedAt) return false;
  return !FINISHED_TASK_STATUSES.includes(blocker.status);
}

/**
 * A string that changes only when an input of findFileOverlaps or the hold
 * logic changes (id, project, status, archived flag, title, hold blocker and
 * planned files). Progress, logs and timestamps are left out on purpose.
 * Planned files are only read for overlap candidates.
 */
export function getOverlapInputKey(tasks: readonly Task[]): string {
  const parts: string[] = [];
  for (const task of tasks) {
    let part = [
      task.id,
      task.projectId,
      task.status,
      task.metadata?.archivedAt ? '1' : '0',
      task.title,
      task.metadata?.holdUntilTaskId ?? '',
    ].join('\u0001');
    if (isOverlapCandidate(task)) {
      const affected = task.metadata?.affectedFiles;
      if (Array.isArray(affected)) part += `\u0004${affected.join('\u0000')}`;
      for (const subtask of task.subtasks ?? []) {
        part += `\u0002${(subtask.files ?? []).join('\u0000')}`;
      }
    }
    parts.push(part);
  }
  return parts.join('\u0003');
}

function overlapListsAreEqual(a: readonly TaskFileOverlap[], b: readonly TaskFileOverlap[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.taskId !== y.taskId || x.title !== y.title || x.files.length !== y.files.length) return false;
    for (let j = 0; j < x.files.length; j++) {
      if (x.files[j] !== y.files[j]) return false;
    }
  }
  return true;
}

/**
 * Keeps the previous arrays (and the previous Map when nothing changed) so
 * consumers that compare by reference do not see a change.
 */
export function reuseFileOverlaps(
  prev: Map<string, TaskFileOverlap[]> | undefined,
  next: Map<string, TaskFileOverlap[]>
): Map<string, TaskFileOverlap[]> {
  if (!prev) return next;
  const merged = new Map<string, TaskFileOverlap[]>();
  let allReused = prev.size === next.size;
  for (const [id, list] of next) {
    const old = prev.get(id);
    if (old && overlapListsAreEqual(old, list)) {
      merged.set(id, old);
    } else {
      merged.set(id, list);
      allReused = false;
    }
  }
  return allReused ? prev : merged;
}

/**
 * Held task id -> title of its active blocker. Same rule as isHoldActive, but
 * with one id lookup table instead of a scan per task.
 */
export function buildHoldBlockerTitles(tasks: readonly Task[]): Map<string, string> {
  const byId = new Map<string, Task>();
  for (const task of tasks) {
    if (!byId.has(task.id)) byId.set(task.id, task);
  }
  const result = new Map<string, string>();
  for (const task of tasks) {
    const blockerId = task.metadata?.holdUntilTaskId;
    if (!blockerId) continue;
    const blocker = byId.get(blockerId);
    if (!blocker || blocker.metadata?.archivedAt) continue;
    if (FINISHED_TASK_STATUSES.includes(blocker.status)) continue;
    result.set(task.id, blocker.title);
  }
  return result;
}

export function reuseHoldBlockerTitles(
  prev: Map<string, string> | undefined,
  next: Map<string, string>
): Map<string, string> {
  if (!prev) return next;
  if (prev.size !== next.size) return next;
  for (const [id, title] of next) {
    if (prev.get(id) !== title) return next;
  }
  return prev;
}

/** True when the overlap and hold-title entries of the given tasks are unchanged. */
export function columnOverlapEntriesAreEqual(
  tasks: readonly Pick<Task, 'id'>[],
  prevOverlaps: Map<string, TaskFileOverlap[]> | undefined,
  nextOverlaps: Map<string, TaskFileOverlap[]> | undefined,
  prevTitles: Map<string, string> | undefined,
  nextTitles: Map<string, string> | undefined
): boolean {
  for (const { id } of tasks) {
    if (prevOverlaps?.get(id) !== nextOverlaps?.get(id)) return false;
    if (prevTitles?.get(id) !== nextTitles?.get(id)) return false;
  }
  return true;
}

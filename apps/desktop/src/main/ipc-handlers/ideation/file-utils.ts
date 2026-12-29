/**
 * File system utilities for ideation operations
 */

import { existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'fs';
import path from 'path';
import { DuplicateDetector, SIMILAR_THRESHOLD } from '../../ai/runners/github/duplicate-detector';
import { normalizeIdeaKeys } from '../../ai/schema/ideation';
import { readProjectRepoConfig } from '../../ai/worktree/project-repo-config';
import { findDisabledArea } from '../../disabled-areas';
import { readTaskOverviews } from '../../ideation-prior-work';
import { safeParseJson } from '../../utils/json-repair';
import type { RawIdea, RawIdeationData } from './types';

/**
 * Read ideation data from file.
 *
 * zeenha fork: the TypeScript ideation runner writes one `<name>_ideas.json`
 * per category and never the combined `ideation.json` (the Python runner it
 * replaced used to). Every operation that reads this file (convert to task,
 * dismiss, archive, delete) then failed with "Ideation not found". When the
 * combined file is missing it is now built from the category files beside it.
 */
export function readIdeationFile(ideationPath: string): RawIdeationData | null {
  if (!existsSync(ideationPath)) {
    return syncIdeationFile(path.dirname(ideationPath), 'all', path.basename(ideationPath));
  }

  try {
    const content = readFileSync(ideationPath, 'utf-8');
    return JSON.parse(content);
  } catch (error) {
    throw new Error(
      error instanceof Error ? error.message : 'Failed to read ideation file'
    );
  }
}

/**
 * Write ideation data to file
 */
export function writeIdeationFile(ideationPath: string, data: RawIdeationData): void {
  try {
    writeFileSync(ideationPath, JSON.stringify(data, null, 2), 'utf-8');
  } catch (error) {
    throw new Error(
      error instanceof Error ? error.message : 'Failed to write ideation file'
    );
  }
}

/**
 * Update timestamp for ideation data
 */
export function updateIdeationTimestamp(data: RawIdeationData): void {
  data.updated_at = new Date().toISOString();
}

// =============================================================================
// Combining the per-category files
// =============================================================================

/** Fields the app writes onto an idea after generation; kept when the same idea is generated again. */
const STATE_FIELDS = ['status', 'linked_task_id'] as const;

/**
 * Converted to a task (stored as `archived` with `linked_task_id`), archived or
 * dismissed: never dropped by a regeneration. zeenha fork: dismissed ideas used to
 * be dropped, so the record that one was turned down was lost after the next run
 * and the run after that could propose it again.
 */
function isPreservedIdea(idea: RawIdea): boolean {
  return Boolean(idea.linked_task_id) || idea.status === 'archived' || idea.status === 'converted' || idea.status === 'dismissed';
}

/**
 * An id for a new idea whose own id a kept one holds. zeenha fork: a numbered
 * id (`sec-001`) continues its series past every number in use (`sec-006`)
 * instead of becoming `sec-001-2`; other ids still get `<id>-2`, `<id>-3`, ...
 * `avoid` holds the ids the rest of the batch will claim.
 */
function freeId(id: string, taken: ReadonlySet<string>, avoid: ReadonlySet<string> = new Set()): string {
  const used = (candidate: string) => taken.has(candidate) || avoid.has(candidate);
  const series = id.match(/^(.*-)(\d+)$/);
  if (series) {
    const [, prefix, digits] = series;
    let max = 0;
    for (const other of [...taken, ...avoid]) {
      const match = other.startsWith(prefix) ? other.slice(prefix.length).match(/^(\d+)$/) : null;
      if (match) max = Math.max(max, Number(match[1]));
    }
    let n = max + 1;
    while (used(`${prefix}${String(n).padStart(digits.length, '0')}`)) n++;
    return `${prefix}${String(n).padStart(digits.length, '0')}`;
  }
  let n = 2;
  while (used(`${id}-${n}`)) n++;
  return `${id}-${n}`;
}

// Lenient on purpose: ideas saved earlier must not be dropped on read; the strict check happens at generation time in the runner.
function isIdea(value: unknown): value is RawIdea {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as RawIdea).id === 'string' &&
    typeof (value as RawIdea).type === 'string' &&
    typeof (value as RawIdea).title === 'string'
  );
}

/**
 * zeenha fork: one field convention in `ideation.json`. The prompts' schemas
 * mixed snake_case (code improvements, UI/UX) and camelCase (security, code
 * quality, performance, docs), and the latter carried no `status` or
 * `created_at`, so the app stamped a new creation date on every load and the
 * task converter, which reads snake_case, dropped their content. Top-level
 * keys become snake_case (the snake_case spelling wins if both exist; the
 * renderer's `taskId` becomes `linked_task_id`), and a missing status or
 * creation date is filled in. Nested values (e.g. `metrics`) are left alone.
 */
export function normalizeIdea(idea: RawIdea, createdAt: string): RawIdea {
  const out = normalizeIdeaKeys(idea);
  out.status ??= 'draft';
  out.created_at ??= createdAt;
  return out as RawIdea;
}

interface CategoryFile {
  file: string;
  mtime: number;
  data: Record<string, unknown>;
}

/** The readable `*_ideas.json` files, oldest first. */
function readCategoryFiles(ideationDir: string): CategoryFile[] {
  if (!existsSync(ideationDir)) return [];
  const files = readdirSync(ideationDir)
    .filter((name) => name.endsWith('_ideas.json')) // backups are *.bak.json, so never match
    .map((name) => path.join(ideationDir, name))
    .map((file) => ({ file, mtime: statSync(file).mtimeMs }))
    .sort((a, b) => a.mtime - b.mtime);

  const out: CategoryFile[] = [];
  for (const { file, mtime } of files) {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf-8');
    } catch {
      continue; // an unreadable file must not block the others
    }
    // Repairs trailing commas, fences and missing commas; an unrepairable file is skipped.
    const data = safeParseJson<unknown>(raw);
    if (typeof data !== 'object' || data === null) continue;
    out.push({ file, mtime, data: data as Record<string, unknown> });
  }
  return out;
}

/**
 * Ideas from the current `*_ideas.json` files, grouped by the idea's own
 * `type`. File names are chosen by the prompts and do not match the type
 * (`ui_ux_ideas.json` holds `ui_ux_improvements`), so they are not relied on.
 * Backups (`*.bak.json`) are ignored. When two files hold the same type, the
 * newest file wins.
 */
export function readIdeasByType(ideationDir: string): Map<string, RawIdea[]> {
  const byType = new Map<string, RawIdea[]>();
  for (const { data, mtime } of readCategoryFiles(ideationDir)) {
    const fromFile = new Map<string, RawIdea[]>();
    for (const value of Object.values(data)) {
      if (!Array.isArray(value)) continue;
      for (const item of value) {
        if (!isIdea(item)) continue;
        const list = fromFile.get(item.type) ?? [];
        list.push(normalizeIdea(item, new Date(mtime).toISOString()));
        fromFile.set(item.type, list);
      }
    }
    // Newer files replace older ones type by type.
    for (const [type, ideas] of fromFile) byType.set(type, ideas);
  }
  return byType;
}

interface DuplicateCandidate {
  kind: 'task' | 'idea';
  id: string;
  title: string;
  body: string;
}

/**
 * zeenha fork: what a new idea could be repeating: the project's tasks and
 * the ideas already turned down or acted on. Never throws.
 */
function loadDuplicateCandidates(
  projectDir: string,
  previousIdeas: readonly RawIdea[],
  isSettled: (idea: RawIdea) => boolean = (idea) =>
    idea.status === 'dismissed' || idea.status === 'archived' || idea.status === 'converted',
): DuplicateCandidate[] {
  const candidates: DuplicateCandidate[] = [];
  try {
    for (const task of readTaskOverviews(projectDir)) candidates.push({ kind: 'task', ...task });
  } catch {
    // a broken spec folder must not fail the sync
  }
  for (const idea of previousIdeas) {
    if (!isSettled(idea)) continue;
    candidates.push({ kind: 'idea', id: idea.id, title: idea.title, body: ideaBody(idea) });
  }
  return candidates;
}

function ideaBody(idea: RawIdea): string {
  return `${idea.description ?? ''}\n${idea.rationale ?? ''}`;
}

const titleKey = (title: string): string => title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export interface PrunedIdeas {
  kept: RawIdea[];
  duplicates: Array<{ title: string; of: { kind: 'task' | 'idea'; id: string } }>;
  /** Titles of ideas past the per-run cap. */
  overCap: string[];
  /** Ideas about an area `.aperant.json` declares switched off. */
  disabled: Array<{ title: string; area: string }>;
}

/** The files an idea names; which field holds them depends on its category's prompt. */
function ideaFiles(idea: RawIdea): unknown[] {
  const fields = normalizeIdeaKeys(idea);
  return [fields.affected_files, fields.affected_areas, fields.affected_components].flatMap((v) => (Array.isArray(v) ? v : []));
}

/**
 * zeenha fork: drop the repeats and the ideas past the cap from what a category's
 * agent just wrote, before anything reads or saves it. The prompt already lists the
 * existing work and the maximum, but nothing enforced either. Ideas about a disabled
 * area go first, so they use no slot; ideas already saved are not checked.
 *
 * An idea is a repeat when its title equals, or its text scores SIMILAR_THRESHOLD or
 * more against, a task, a dismissed/archived/converted idea, a saved draft of a
 * category this run does not replace, an idea from a category already finished in
 * this run, or an earlier idea of the same file. That threshold is safe: across the
 * 374 saved ideas and 466 tasks of a real project no two different pieces of work
 * scored above 0.50. A saved draft of the same category is not a repeat, because this
 * run replaces it.
 *
 * The category files are rewritten, keeping their modification times (the newest file
 * wins in readIdeasByType). Older files lose their superseded ideas of this type, so
 * they cannot come back when every new idea was dropped.
 */
export function pruneGeneratedIdeas(
  ideationDir: string,
  type: string,
  options: { projectDir: string; maxIdeas: number; runTypes: readonly string[]; finishedTypes: Iterable<string> },
): PrunedIdeas {
  const files = readCategoryFiles(ideationDir);
  const ofType = (value: unknown): value is RawIdea => isIdea(value) && value.type === type;
  const holdsType = ({ data }: CategoryFile) => Object.values(data).some((v) => Array.isArray(v) && v.some(ofType));
  const current = files.filter(holdsType).at(-1);
  if (!current) return { kept: [], duplicates: [], overCap: [], disabled: [] };

  let saved: RawIdea[] = [];
  try {
    const data = JSON.parse(readFileSync(path.join(ideationDir, 'ideation.json'), 'utf-8')) as RawIdeationData;
    saved = (data.ideas ?? []).map((idea) => normalizeIdea(idea, ''));
  } catch {
    // no combined file yet
  }
  const candidates = loadDuplicateCandidates(
    options.projectDir,
    saved,
    (idea) => isPreservedIdea(idea) || !options.runTypes.includes(idea.type),
  );
  const asCandidate = (idea: RawIdea): DuplicateCandidate => ({
    kind: 'idea', id: idea.id, title: idea.title, body: ideaBody(idea),
  });
  const byType = readIdeasByType(ideationDir);
  for (const finished of options.finishedTypes) {
    if (finished !== type) candidates.push(...(byType.get(finished) ?? []).map(asCandidate));
  }

  const detector = new DuplicateDetector();
  const { disabledAreas } = readProjectRepoConfig(options.projectDir);
  const result: PrunedIdeas = { kept: [], duplicates: [], overCap: [], disabled: [] };
  const keep = new Set<unknown>();
  for (const value of Object.values(current.data)) {
    if (!Array.isArray(value)) continue;
    for (const idea of value) {
      if (!ofType(idea)) continue;
      const area = findDisabledArea({ title: idea.title, files: ideaFiles(idea) }, disabledAreas);
      if (area) {
        result.disabled.push({ title: idea.title, area: area.name });
        continue;
      }
      const text = asCandidate(idea);
      const repeated =
        candidates.find((c) => titleKey(c.title) !== '' && titleKey(c.title) === titleKey(idea.title)) ??
        detector.findMostSimilar(text, candidates, SIMILAR_THRESHOLD, { ignoreEmptyEntities: true })?.candidate;
      if (repeated) {
        result.duplicates.push({ title: idea.title, of: { kind: repeated.kind, id: repeated.id } });
      } else if (result.kept.length >= options.maxIdeas) {
        result.overCap.push(idea.title);
      } else {
        keep.add(idea);
        candidates.push(text);
        result.kept.push(normalizeIdea(idea, new Date(current.mtime).toISOString()));
      }
    }
  }

  for (const entry of files) {
    if (!holdsType(entry)) continue;
    let changed = false;
    for (const [key, value] of Object.entries(entry.data)) {
      if (!Array.isArray(value)) continue;
      const remaining = value.filter((item) => !ofType(item) || keep.has(item));
      if (remaining.length === value.length) continue;
      entry.data[key] = remaining;
      changed = true;
    }
    if (!changed) continue;
    writeFileSync(entry.file, JSON.stringify(entry.data, null, 2), 'utf-8');
    utimesSync(entry.file, entry.mtime / 1000, entry.mtime / 1000);
  }
  return result;
}

/**
 * Bring `ideation.json` up to date with the category files.
 *
 * - `regenerated = 'all'` (or no combined file yet): every category comes from its file.
 * - otherwise only the listed idea types are replaced; every other type keeps
 *   what `ideation.json` already holds, so dismissals, archives and deletions
 *   made in the app are not undone.
 *
 * A regenerated idea with the same title as a saved one of its type keeps the
 * saved id, status and task link. A saved idea that was converted to a task,
 * archived or dismissed is kept even when the new run did not produce it again; a new idea
 * whose id it holds gets a free id instead. Returns the written data, or null
 * when there are no ideas at all (nothing is written then).
 */
export function syncIdeationFile(
  ideationDir: string,
  regenerated: readonly string[] | 'all',
  fileName = 'ideation.json',
  options: { projectDir?: string } = {},
): RawIdeationData | null {
  const ideationPath = path.join(ideationDir, fileName);
  const existing = existsSync(ideationPath)
    ? (JSON.parse(readFileSync(ideationPath, 'utf-8')) as RawIdeationData)
    : null;
  const fromFiles = readIdeasByType(ideationDir);

  const replaceAll = regenerated === 'all' || existing === null;
  const replaced = new Set(replaceAll ? fromFiles.keys() : regenerated.filter((t) => fromFiles.has(t)));

  // Ideas saved before normalizeIdea existed are converted on the next sync.
  const savedAt = existing?.generated_at ?? new Date().toISOString();
  const previousIdeas = (existing?.ideas ?? []).map((idea) => normalizeIdea(idea, savedAt));
  const kept = previousIdeas.filter((idea) => !replaced.has(idea.type));
  const candidates = options.projectDir ? loadDuplicateCandidates(options.projectDir, previousIdeas) : [];
  const detector = new DuplicateDetector();
  const fresh: RawIdea[] = [];
  const retained: RawIdea[] = [];
  const takenIds = new Set(kept.map((idea) => idea.id));
  for (const type of replaced) {
    const previousOfType = previousIdeas.filter((idea) => idea.type === type);
    const consumed = new Set<RawIdea>();
    const generated = fromFiles.get(type) ?? [];
    // Ids are positional (the second idea is always `*-002`), so a regenerated
    // idea is matched to a saved one by its TITLE, preferring the same id.
    const matches = generated.map((idea) => {
      const match =
        previousOfType.find((p) => !consumed.has(p) && p.id === idea.id && p.title === idea.title) ??
        previousOfType.find((p) => !consumed.has(p) && p.title === idea.title);
      if (match) consumed.add(match);
      return match;
    });
    for (const match of matches) if (match) takenIds.add(match.id);
    // zeenha fork: a saved idea that became a task (or was archived) stays,
    // whatever the new run produced. It used to be dropped whenever the idea at
    // its id had a different title, leaving the task with no idea behind it.
    for (const previous of previousOfType) {
      if (!consumed.has(previous) && isPreservedIdea(previous)) {
        retained.push(previous);
        takenIds.add(previous.id);
      }
    }
    generated.forEach((idea, index) => {
      const previous = matches[index];
      const merged: RawIdea = { ...idea };
      if (previous) {
        merged.id = previous.id; // a task or a dismissal refers to it by this id
        for (const field of STATE_FIELDS) {
          if (previous[field] !== undefined) merged[field] = previous[field];
        }
      } else if (takenIds.has(merged.id)) {
        merged.id = freeId(merged.id, takenIds, new Set(generated.slice(index + 1).map((later) => later.id)));
        takenIds.add(merged.id);
      } else {
        takenIds.add(merged.id);
      }
      // zeenha fork: flag, never remove, an idea that repeats a task or a turned-down idea.
      // An idea matched to a saved non-draft idea is that idea and already has its state.
      delete merged.possible_duplicate_of;
      if (candidates.length > 0 && !(previous && previous.status !== 'draft')) {
        const linked = typeof merged.linked_task_id === 'string' ? merged.linked_task_id : undefined;
        const pool = candidates.filter(
          (c) => !(c.kind === 'idea' && c.id === merged.id) && !(c.kind === 'task' && c.id === linked),
        );
        const text = { title: merged.title, body: `${merged.description ?? ''}\n${merged.rationale ?? ''}` };
        const found = detector.findMostSimilar(text, pool, SIMILAR_THRESHOLD, { ignoreEmptyEntities: true });
        if (found) {
          merged.possible_duplicate_of = {
            kind: found.candidate.kind,
            id: found.candidate.id,
            score: Number(found.score.toFixed(2)),
            title: found.candidate.title,
          };
        }
      }
      fresh.push(merged);
    });
  }

  const ideas = [...kept, ...retained, ...fresh];
  if (ideas.length === 0 && existing === null) return null;

  // Ids must stay unique: `find(id)` drives every operation on an idea.
  const seen = new Set<string>();
  const unique = ideas.filter((idea) => {
    if (seen.has(idea.id)) return false;
    seen.add(idea.id);
    return true;
  });

  const now = new Date().toISOString();
  const types = [...new Set(unique.map((idea) => idea.type))];
  const data: RawIdeationData = {
    ...(existing ?? {}),
    id: existing?.id ?? `ideation-${Date.now()}`,
    // zeenha fork: kept in step with the ideas; it never gained a type added after the first run
    config: {
      ...(existing?.config ?? {}),
      enabled_types: [...new Set([...(existing?.config?.enabled_types ?? []), ...types])],
    },
    ideas: unique,
    generated_at: existing?.generated_at ?? now,
    updated_at: now,
  };
  writeIdeationFile(ideationPath, data);
  return data;
}

/**
 * zeenha fork: areas a repository declares as switched off (`disabledAreas` in
 * `.aperant.json`). Task 222 hardened Sentry reporting in builds that never send
 * a report, so automatic ideas and tasks about such an area are dropped. A task
 * a person writes is never checked against this.
 */
import path from 'node:path';

import type { DisabledArea } from './ai/worktree/project-repo-config';

export interface AreaCandidate {
  title: string;
  /** Files the item says it would change, as an agent wrote them. */
  files?: readonly unknown[];
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function hasWord(title: string, keyword: string): boolean {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(keyword)}(?![\\p{L}\\p{N}_])`, 'iu').test(title);
}

const cleanPath = (value: string) => path.posix.normalize(value.trim().replace(/\\/g, '/')).replace(/\/$/, '');

/** Agents annotate files by hand: "a.ts (new)", "a.ts:12-30", "`a.ts`". */
const listedFile = (value: string) => cleanPath(value.replace(/`/g, '').replace(/\s+\(.*$/, '').replace(/:\d[\d,:-]*$/, ''));

function isInside(file: unknown, areaPaths: readonly string[]): boolean {
  if (typeof file !== 'string') return false;
  const name = listedFile(file);
  return areaPaths.some((p) => name === cleanPath(p) || name.startsWith(`${cleanPath(p)}/`));
}

/**
 * The area an item belongs to: its title has one of the keywords as a whole word,
 * or it lists files and all of them are inside the area. A mention in the
 * description, or one of the area's files among others, is not enough.
 */
export function findDisabledArea(item: AreaCandidate, areas: readonly DisabledArea[] = []): DisabledArea | undefined {
  const files = item.files ?? [];
  return areas.find(
    (area) =>
      area.keywords.some((keyword) => hasWord(item.title, keyword)) ||
      (files.length > 0 && files.every((file) => isInside(file, area.paths))),
  );
}

/** Prompt section for the ideation and roadmap agents; undefined when nothing is switched off. */
export function disabledAreasNote(areas: readonly DisabledArea[] = []): string | undefined {
  if (areas.length === 0) return undefined;
  const lines = areas.map((area) => {
    const paths = area.paths.length > 0 ? ` (${area.paths.map((p) => `\`${p}\``).join(', ')})` : '';
    return `- **${area.name}**${paths}${area.reason ? `: ${area.reason}` : ''}`;
  });
  return [
    '## Areas that are switched off',
    'The owner switched these parts of the project off, so work on them is useless to them. Do not propose anything about them; such proposals are discarded.',
    lines.join('\n'),
  ].join('\n\n');
}

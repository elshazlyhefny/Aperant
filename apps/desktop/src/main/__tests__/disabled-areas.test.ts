/** zeenha fork: `disabledAreas` in `.aperant.json`: parsing, matching and the prompt note. */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type DisabledArea, readProjectRepoConfig } from '../ai/worktree/project-repo-config';
import { disabledAreasNote, findDisabledArea } from '../disabled-areas';

const sentry: DisabledArea = {
  name: 'Sentry', reason: 'No DSN', keywords: ['Sentry'], paths: ['src/main/sentry.ts', 'src/telemetry/'],
};

describe('readProjectRepoConfig disabledAreas', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(path.join(tmpdir(), 'disabled-areas-')); });
  afterEach(() => rmSync(project, { recursive: true, force: true }));
  const read = (disabledAreas: unknown) => {
    writeFileSync(path.join(project, '.aperant.json'), JSON.stringify({ baseBranch: 'main', disabledAreas }));
    return readProjectRepoConfig(project);
  };

  it('keeps valid entries and ignores the rest', () => {
    expect(read([
      { name: ' Sentry ', reason: 'No DSN', keywords: ['Sentry', '', 5], paths: ['src/sentry.ts', '../out', '/etc', '.'] },
      { name: 'Only paths', paths: ['src/updater'] },
      { name: 'Nothing usable', keywords: [' '], paths: ['../out'] },
      { reason: 'no name', keywords: ['x'] },
      'text', null,
    ]).disabledAreas).toEqual([
      { name: 'Sentry', reason: 'No DSN', keywords: ['Sentry'], paths: ['src/sentry.ts'] },
      { name: 'Only paths', reason: '', keywords: [], paths: ['src/updater'] },
    ]);
  });

  it('is absent when nothing valid is declared, without affecting the other keys', () => {
    for (const value of [undefined, 'Sentry', {}, [], [{ name: 'x' }]]) {
      expect(read(value)).toMatchObject({ baseBranch: 'main', disabledAreas: undefined });
    }
  });
});

describe('findDisabledArea', () => {
  const match = (title: string, files?: unknown[]) => findDisabledArea({ title, files }, [sentry])?.name;

  it('matches a keyword in the title as a whole word, in any case', () => {
    expect(match('Strip credentials from Sentry reports')).toBe('Sentry');
    expect(match('Mask paths (SENTRY)')).toBe('Sentry');
    expect(match('Watch the sentryway')).toBeUndefined();
    expect(match('Fix my_sentry_table')).toBeUndefined();
  });

  it('treats keywords as text, not as a pattern', () => {
    expect(findDisabledArea({ title: 'Port to Cxx' }, [{ ...sentry, keywords: ['C++', 'C..'] }])).toBeUndefined();
    expect(findDisabledArea({ title: 'Port to C++ now' }, [{ ...sentry, keywords: ['C++'] }])).toBeDefined();
  });

  it('matches when every listed file is inside the area', () => {
    expect(match('Mask errors', ['src/main/sentry.ts:12-30', './src/telemetry/a/b.ts (new)', '`src/telemetry/c.ts`'])).toBe('Sentry');
  });

  it('does not match one shared file, a sibling, an escaping path, or an item without files', () => {
    expect(match('Mask errors', ['src/main/sentry.ts', 'src/main/index.ts'])).toBeUndefined();
    expect(match('Mask errors', ['src/telemetry-old/a.ts'])).toBeUndefined();
    expect(match('Mask errors', ['src/telemetry/../main/index.ts'])).toBeUndefined();
    expect(match('Mask errors', ['src/main/sentry.ts', 7])).toBeUndefined();
    expect(match('Mask errors', [])).toBeUndefined();
    expect(match('Mask errors')).toBeUndefined();
  });

  it('does not look at the description', () => {
    const idea = { title: 'Mask errors', description: 'Errors reach Sentry unmasked' };
    expect(findDisabledArea(idea, [sentry])).toBeUndefined();
  });

  it('matches nothing when no area is declared', () => {
    expect(findDisabledArea({ title: 'Sentry' })).toBeUndefined();
  });
});

describe('disabledAreasNote', () => {
  it('names each area with its reason and files, or is absent', () => {
    const note = disabledAreasNote([sentry, { name: 'Updates', reason: '', keywords: ['updater'], paths: [] }]) ?? '';
    expect(note).toContain('Do not propose anything about them');
    expect(note).toContain('- **Sentry** (`src/main/sentry.ts`, `src/telemetry/`): No DSN');
    expect(note).toMatch(/- \*\*Updates\*\*$/);
    expect(disabledAreasNote([])).toBeUndefined();
    expect(disabledAreasNote()).toBeUndefined();
  });
});

describe("this repository's own areas", () => {
  const root = path.resolve(__dirname, '../../../../..');
  const { disabledAreas = [] } = readProjectRepoConfig(root);

  it('name files that exist', () => {
    expect(disabledAreas.map((a) => a.name)).toEqual(['Sentry error reporting', 'In-app updates']);
    expect(disabledAreas.flatMap((a) => a.paths).filter((p) => !existsSync(path.join(root, p)))).toEqual([]);
  });

  it('catch the Sentry idea behind task 222 but not ordinary updates', () => {
    expect(findDisabledArea({ title: 'Strip credentials and request payloads from Sentry error reports' }, disabledAreas)?.name).toBe('Sentry error reporting');
    expect(findDisabledArea({ title: 'Stop the file-overlap maps from re-rendering on each progress update' }, disabledAreas)).toBeUndefined();
  });
});

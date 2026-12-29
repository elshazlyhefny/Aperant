/** zeenha fork: repeats and ideas past the cap are removed before anything is saved. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pruneGeneratedIdeas, readIdeasByType, syncIdeationFile } from '../file-utils';

let project: string;
let dir: string;
beforeEach(() => {
  project = mkdtempSync(path.join(tmpdir(), 'ideation-prune-'));
  dir = path.join(project, '.auto-claude', 'ideation');
  mkdirSync(dir, { recursive: true });
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

const TOPICS = [
  ['Low-stock reorder drafts', 'Draft stock orders automatically for products whose inventory runs low'],
  ['Zebra crossing theme', 'Colourful animated login background gradients'],
  ['Export payroll to CSV', 'Accountants download monthly wages as spreadsheet rows'],
  ['Retry failed webhooks', 'Queue undelivered events and send them with backoff'],
  ['Arabic keyboard shortcuts', 'Map hotkeys by physical position on right-to-left layouts'],
] as const;
const idea = (id: string, type: string, topic: number, extra: object = {}) => ({
  id, type, title: TOPICS[topic][0], description: TOPICS[topic][1], rationale: '', ...extra,
});
function write(name: string, data: unknown, ageSeconds = 0) {
  const file = path.join(dir, name);
  writeFileSync(file, JSON.stringify(data));
  const when = Date.now() / 1000 - ageSeconds;
  utimesSync(file, when, when);
}
function task(id: string, topic: number) {
  const spec = path.join(project, '.auto-claude', 'specs', id);
  mkdirSync(spec, { recursive: true });
  writeFileSync(path.join(spec, 'spec.md'), `# ${TOPICS[topic][0]}\n\n## Overview\n${TOPICS[topic][1]}\n`);
}
const prune = (type = 'code_quality', over: Partial<Parameters<typeof pruneGeneratedIdeas>[2]> = {}) =>
  pruneGeneratedIdeas(dir, type, { projectDir: project, maxIdeas: 3, runTypes: [type], finishedTypes: [], ...over });
const titles = (ideas: Array<{ title: string }>) => ideas.map((i) => i.title);

describe('pruneGeneratedIdeas', () => {
  it('drops ideas about a disabled area without using a slot, and keeps saved ones', () => {
    writeFileSync(path.join(project, '.aperant.json'), JSON.stringify({
      disabledAreas: [{ name: 'Webhooks', reason: 'off', keywords: ['webhooks'], paths: ['src/hooks'] }],
    }));
    const saved = idea('old', 'code_quality', 3, { status: 'archived', linked_task_id: '010-webhooks', title: 'Sign webhooks' });
    writeFileSync(path.join(dir, 'ideation.json'), JSON.stringify({ ideas: [saved] }));
    write('q_ideas.json', { code_quality: [
      idea('a', 'code_quality', 3),
      idea('b', 'code_quality', 0, { affectedFiles: ['src/hooks/a.ts'] }),
      idea('c', 'code_quality', 1, { affected_areas: ['src/hooks/a.ts', 'src/app.ts'] }),
      idea('d', 'code_quality', 2, { description: 'Also mentions webhooks' }),
    ] });

    const result = prune('code_quality', { maxIdeas: 2 });

    expect(result.disabled).toEqual([{ title: TOPICS[3][0], area: 'Webhooks' }, { title: TOPICS[0][0], area: 'Webhooks' }]);
    expect(result.kept.map((i) => i.id)).toEqual(['c', 'd']);
    expect(result.overCap).toEqual([]);
    expect(titles(syncIdeationFile(dir, ['code_quality'])?.ideas ?? [])).toEqual(['Sign webhooks', TOPICS[1][0], TOPICS[2][0]]);
  });

  it('keeps the first ideas up to the cap and rewrites the file', () => {
    write('q_ideas.json', { code_quality: [0, 1, 2, 3, 4].map((t) => idea(`cq-${t}`, 'code_quality', t)), metadata: { n: 5 } });
    const before = statSync(path.join(dir, 'q_ideas.json')).mtimeMs;

    const result = prune();

    expect(titles(result.kept)).toEqual([TOPICS[0][0], TOPICS[1][0], TOPICS[2][0]]);
    expect(result.overCap).toEqual([TOPICS[3][0], TOPICS[4][0]]);
    expect(titles(readIdeasByType(dir).get('code_quality') ?? [])).toEqual(titles(result.kept));
    expect(JSON.parse(readFileSync(path.join(dir, 'q_ideas.json'), 'utf-8')).metadata).toEqual({ n: 5 });
    expect(Math.abs(statSync(path.join(dir, 'q_ideas.json')).mtimeMs - before)).toBeLessThan(5);
  });

  it('drops repeats of tasks, settled ideas, other categories and the same file; repeats use no slot', () => {
    task('038-low-stock', 0);
    writeFileSync(path.join(dir, 'ideation.json'), JSON.stringify({ ideas: [
      idea('old-1', 'code_quality', 1, { status: 'dismissed' }),
      idea('old-2', 'ui_ux_improvements', 2, { status: 'draft' }),
    ] }));
    write('q_ideas.json', { code_quality: [
      idea('a', 'code_quality', 0), idea('b', 'code_quality', 1), idea('c', 'code_quality', 2),
      idea('d', 'code_quality', 3), idea('e', 'code_quality', 3), idea('f', 'code_quality', 4),
    ] });

    const result = prune('code_quality', { maxIdeas: 2 });

    expect(result.kept.map((i) => i.id)).toEqual(['d', 'f']);
    expect(result.duplicates.map((d) => d.of)).toEqual([
      { kind: 'task', id: '038-low-stock' }, { kind: 'idea', id: 'old-1' }, { kind: 'idea', id: 'old-2' }, { kind: 'idea', id: 'd' },
    ]);
    expect(result.overCap).toEqual([]);
  });

  it('drops an idea a category finished earlier in the run already proposed', () => {
    write('a_ideas.json', { security_hardening: [idea('s', 'security_hardening', 3)] }, 10);
    write('q_ideas.json', { code_quality: [idea('q', 'code_quality', 3)] });
    const runTypes = ['security_hardening', 'code_quality'];
    expect(prune('code_quality', { runTypes, finishedTypes: ['security_hardening', 'code_quality'] }).duplicates).toHaveLength(1);
  });

  it('allows a saved draft this run replaces, in this or a later category', () => {
    writeFileSync(path.join(dir, 'ideation.json'), JSON.stringify({ ideas: [
      idea('old-1', 'code_quality', 0, { status: 'draft' }), idea('old-2', 'seo_improvements', 1, { status: 'draft' }),
    ] }));
    write('q_ideas.json', { code_quality: [idea('a', 'code_quality', 0), idea('b', 'code_quality', 1)] });
    expect(prune('code_quality', { runTypes: ['code_quality', 'seo_improvements'] }).kept).toHaveLength(2);
  });

  it('keeps two different ideas about the same area', () => {
    write('q_ideas.json', { code_quality: [
      { ...idea('a', 'code_quality', 0), title: 'Search the sold-packages tab by client name or phone, and filter it by status', description: 'The holders tab lists every sold package with no way to find one client' },
      { ...idea('b', 'code_quality', 0), title: 'Memberships list: search by client name or phone and filter by status', description: 'Staff scroll through all memberships to answer a question about one person' },
    ] });
    expect(prune().kept).toHaveLength(2);
  });

  it('does not bring back an older file when every new idea was a repeat, and keeps the saved drafts', () => {
    task('038-low-stock', 0);
    writeFileSync(path.join(dir, 'ideation.json'), JSON.stringify({ ideas: [idea('kept', 'code_quality', 4, { status: 'draft' })] }));
    write('old_ideas.json', { code_quality: [idea('stale', 'code_quality', 2)], other: [idea('o', 'seo_improvements', 3)] }, 100);
    write('new_ideas.json', { code_quality: [idea('n', 'code_quality', 0)] });

    expect(prune().kept).toEqual([]);
    expect([...readIdeasByType(dir).keys()]).toEqual(['seo_improvements']);
    const data = syncIdeationFile(dir, ['code_quality'], 'ideation.json', { projectDir: project });
    expect(data?.ideas?.map((i) => i.id)).toEqual(['kept']);
  });

  it('returns nothing when the category has no file', () => {
    expect(prune()).toEqual({ kept: [], duplicates: [], overCap: [], disabled: [] });
    expect(existsSync(path.join(dir, 'ideation.json'))).toBe(false);
  });
});

describe('syncIdeationFile', () => {
  it('keeps a dismissed idea when its category is generated again, so it stays turned down', () => {
    writeFileSync(path.join(dir, 'ideation.json'), JSON.stringify({ ideas: [idea('cq-001', 'code_quality', 1, { status: 'dismissed' })] }));
    write('q_ideas.json', { code_quality: [idea('cq-001', 'code_quality', 2)] });
    const data = syncIdeationFile(dir, ['code_quality']);
    expect(data?.ideas?.map((i) => [i.id, i.title, i.status])).toEqual([
      ['cq-001', TOPICS[1][0], 'dismissed'], ['cq-002', TOPICS[2][0], 'draft'],
    ]);
  });
});

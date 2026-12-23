/**
 * zeenha fork: converting ideas to tasks against the shapes the ideation runner
 * really writes. Four of the six types are camelCase; converted ideas are stored
 * as status "archived" with linked_task_id.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ref = vi.hoisted(() => ({ path: '' }));
vi.mock('../../../project-store', () => ({
  projectStore: { getProject: () => ({ id: 'p1', path: ref.path, autoBuildPath: '.auto-claude' }) },
}));

import { dismissAllIdeas } from '../idea-manager';
import { buildTaskDescription, convertIdeaToTask } from '../task-converter';
import { transformIdeaFromSnakeCase } from '../transformers';
import type { RawIdea } from '../types';

const ideationDir = () => path.join(ref.path, '.auto-claude', 'ideation');
const ideationFile = () => path.join(ideationDir(), 'ideation.json');

beforeEach(() => {
  ref.path = mkdtempSync(path.join(tmpdir(), 'ideation-convert-'));
  mkdirSync(ideationDir(), { recursive: true });
});
afterEach(() => rmSync(ref.path, { recursive: true, force: true }));

const base = { description: 'd', rationale: 'r', status: 'draft' };

describe('converted ideas', () => {
  it('keeps the camelCase fields of a security idea on the task it becomes', async () => {
    const sec = { ...base, id: 'sec-001', type: 'security_hardening', title: 'Require MFA', severity: 'high', affectedFiles: ['app/Auth.php'] };
    writeFileSync(ideationFile(), JSON.stringify({ ideas: [sec] }));

    const result = await convertIdeaToTask({} as never, 'p1', 'sec-001');

    expect(result.success).toBe(true);
    const specDir = path.join(ref.path, '.auto-claude', 'specs', result.data?.specId ?? '');
    const metadata = JSON.parse(readFileSync(path.join(specDir, 'task_metadata.json'), 'utf-8'));
    expect(metadata.affectedFiles).toEqual(['app/Auth.php']);
  });

  it('keeps estimatedEffort and targetAudience of a camelCase documentation idea', async () => {
    const doc = { ...base, id: 'doc-001', type: 'documentation_gaps', title: 'Doc the scheduler', estimatedEffort: 'small', targetAudience: 'operators', affectedAreas: ['docs/'] };
    writeFileSync(ideationFile(), JSON.stringify({ ideas: [doc] }));

    const result = await convertIdeaToTask({} as never, 'p1', 'doc-001');

    const metadata = JSON.parse(readFileSync(path.join(ref.path, '.auto-claude', 'specs', result.data?.specId ?? '', 'task_metadata.json'), 'utf-8'));
    expect(metadata).toMatchObject({ estimatedEffort: 'small', targetAudience: 'operators', affectedFiles: ['docs/'] });
  });

  it('converts when only the per-category files exist (no ideation.json yet)', async () => {
    const sec = { ...base, id: 'sec-002', type: 'security_hardening', title: 'Rotate keys' };
    writeFileSync(path.join(ideationDir(), 'security_hardening_ideas.json'), JSON.stringify({ security_hardening: [sec] }));

    const result = await convertIdeaToTask({} as never, 'p1', 'sec-002');

    expect(result.success).toBe(true);
  });

  it('links a converted idea to its task after a reload', () => {
    const idea = { ...base, id: 'sec-001', type: 'security_hardening', title: 'T', status: 'archived', linked_task_id: '005-require-mfa' } as RawIdea;
    expect(transformIdeaFromSnakeCase(idea).taskId).toBe('005-require-mfa');
    expect(transformIdeaFromSnakeCase({ ...idea, linked_task_id: undefined }).taskId).toBeUndefined();
  });

  it('"Dismiss all" leaves converted (archived) ideas alone', async () => {
    const ideas = [
      { ...base, id: 'a', type: 'code_quality', title: 'A', status: 'archived', linked_task_id: '005-x' },
      { ...base, id: 'b', type: 'code_quality', title: 'B' },
    ];
    writeFileSync(ideationFile(), JSON.stringify({ ideas }));

    await dismissAllIdeas({} as never, 'p1');

    const saved = JSON.parse(readFileSync(ideationFile(), 'utf-8')).ideas;
    expect(saved.map((i: { status: string }) => i.status)).toEqual(['archived', 'dismissed']);
  });

  // zeenha fork: the shared allocator runs these checks under its lock.
  it('converts an idea once: concurrent and repeated requests create one spec and link it', async () => {
    const sec = { ...base, id: 'sec-010', type: 'security_hardening', title: 'Pin deps' };
    writeFileSync(ideationFile(), JSON.stringify({ ideas: [sec] }));

    const results = await Promise.all([
      convertIdeaToTask({} as never, 'p1', 'sec-010'),
      convertIdeaToTask({} as never, 'p1', 'sec-010'),
    ]);
    const again = await convertIdeaToTask({} as never, 'p1', 'sec-010');

    const ok = results.filter((r) => r.success);
    expect(ok).toHaveLength(1);
    expect(ok[0].data?.specId).toBe('001-pin-deps');
    expect(again).toEqual({ success: false, error: 'Idea has already been converted to task: 001-pin-deps' });
    expect(readdirSync(path.join(ref.path, '.auto-claude', 'specs'))).toEqual(['001-pin-deps']);
    const saved = JSON.parse(readFileSync(ideationFile(), 'utf-8')).ideas[0];
    expect(saved).toMatchObject({ status: 'archived', linked_task_id: '001-pin-deps' });
  });

  it('reports a missing idea without allocating a spec', async () => {
    writeFileSync(ideationFile(), JSON.stringify({ ideas: [] }));
    expect(await convertIdeaToTask({} as never, 'p1', 'nope')).toEqual({ success: false, error: 'Idea not found' });
    expect(readdirSync(path.join(ref.path, '.auto-claude', 'specs'))).toEqual([]);
  });

  it('writes the idea sections into spec.md, which the planner reads', async () => {
    const sec = {
      ...base, id: 'sec-003', type: 'security_hardening', title: 'Restrict Telescope', severity: 'high',
      currentRisk: 'staff read tokens', remediation: "Extend hideRequestParameters with 'otp' and 'code'", affectedFiles: ['app/Providers/TelescopeServiceProvider.php'],
    };
    writeFileSync(ideationFile(), JSON.stringify({ ideas: [sec] }));

    const result = await convertIdeaToTask({} as never, 'p1', 'sec-003');

    const spec = readFileSync(path.join(ref.path, '.auto-claude', 'specs', result.data?.specId ?? '', 'spec.md'), 'utf-8');
    expect(spec).toContain("## Remediation\nExtend hideRequestParameters with 'otp' and 'code'");
    expect(spec).toContain('## Affected Files\n- app/Providers/TelescopeServiceProvider.php');
    expect(spec).toContain('## Current Risk\nstaff read tokens');
    expect(spec).toContain('## Overview\n\nd');
  });

  it.each([
    ['code_quality', { proposedChange: 'Split it', codeExample: 'a()', breakingChange: true }, ['## Proposed Change\nSplit it', '## Code Example\n```\na()\n```', '## Breaking Change\nYes']],
    ['performance_optimizations', { implementation: 'Cache it', tradeoffs: 'Memory', affectedAreas: ['x.ts'] }, ['## Implementation\nCache it', '## Tradeoffs\nMemory', '## Affected Areas\n- x.ts']],
    ['documentation_gaps', { proposedContent: 'A guide', targetAudience: 'operators' }, ['## Proposed Content\nA guide', '## Target Audience\noperators']],
    ['seo_improvements', { category: 'structured_data', proposed_change: 'Emit JSON-LD', affected_pages: ['/venues/{slug}'], references: ['https://schema.org/LocalBusiness'] }, ['## Category\nstructured_data', '## Proposed Change\nEmit JSON-LD', '## Affected Pages\n- /venues/{slug}', '## References\n- https://schema.org/LocalBusiness']],
  ])('carries the %s sections into the task', (type, fields, expected) => {
    const description = buildTaskDescription({ ...base, id: 'x', type, title: 'T', ...fields } as RawIdea);
    for (const section of expected) expect(description).toContain(section);
  });

  it('hands the measured baseline of a performance idea to the task and the card', () => {
    const idea = {
      ...base, id: 'p', type: 'performance_optimizations', title: 'T',
      measurement: { what: 'Queries per page', method: 'Counted in api.ts:48', value: '51 queries' },
    } as RawIdea;
    const description = buildTaskDescription(idea);
    expect(description).toContain('## Measured Baseline\nQueries per page: 51 queries\nMeasured with: Counted in api.ts:48');
    expect(description).toContain('Repeat this measurement before and after the change');
    expect(transformIdeaFromSnakeCase(idea)).toMatchObject({ currentMetric: expect.stringContaining('51 queries') });

    const saved = { ...base, id: 'old', type: 'performance_optimizations', title: 'T', current_metric: '300KB' } as RawIdea;
    expect(buildTaskDescription(saved)).not.toContain('Measured Baseline');
    expect(transformIdeaFromSnakeCase(saved)).toMatchObject({ currentMetric: '300KB' });
  });

  it('leaves out empty sections instead of printing "undefined"', () => {
    const description = buildTaskDescription({ ...base, id: 'u', type: 'ui_ux_improvements', title: 'T', breaking_change: false } as RawIdea);
    expect(description).not.toContain('undefined');
    expect(description).not.toContain('## Current State');
  });

  it('reads an SEO idea in either spelling and keeps its files on the task', async () => {
    const seo = { ...base, id: 'seo-001', type: 'seo_improvements', title: 'Add hreflang', category: 'internationalization', impact: 'high', affected_pages: ['/'], affectedFiles: ['nuxt.config.ts'], estimated_effort: 'small' };
    expect(transformIdeaFromSnakeCase(seo as RawIdea)).toMatchObject({
      type: 'seo_improvements', category: 'internationalization', impact: 'high', affectedPages: ['/'], affectedFiles: ['nuxt.config.ts'], estimatedEffort: 'small',
    });
    writeFileSync(path.join(ideationDir(), 'seo_improvements_ideas.json'), JSON.stringify({ seo_improvements: [seo] }));

    const result = await convertIdeaToTask({} as never, 'p1', 'seo-001');

    expect(result.success).toBe(true);
    const metadata = JSON.parse(readFileSync(path.join(ref.path, '.auto-claude', 'specs', result.data?.specId ?? '', 'task_metadata.json'), 'utf-8'));
    expect(metadata).toMatchObject({ ideationType: 'seo_improvements', impact: 'high', estimatedEffort: 'small', affectedFiles: ['nuxt.config.ts'] });
  });

  it('shows code quality metrics whichever spelling the agent used', () => {
    const idea = { ...base, id: 'cq', type: 'code_quality', title: 'T', metrics: { line_count: 1070, duplicateLines: 4 } } as RawIdea;
    expect((transformIdeaFromSnakeCase(idea) as { metrics: unknown }).metrics).toEqual({ lineCount: 1070, duplicateLines: 4 });
  });
});

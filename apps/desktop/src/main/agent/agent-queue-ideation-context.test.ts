/**
 * zeenha fork: the ideation queue hands every category the stale-checkout note
 * and its own prior-work note. Both were only tested at the runner, so the
 * wiring here could be dropped without any test failing.
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runs = vi.hoisted(() => [] as Array<{ ideationType: string; checkoutNote?: string; priorWorkNote?: string; maxIdeasPerType?: number }>);
const writeIdeas = vi.hoisted(() => ({ fn: null as null | ((ideationType: string) => void) }));

vi.mock('../ai/runners/ideation', () => ({
  IDEATION_TYPES: ['security_hardening', 'code_quality'],
  runIdeation: vi.fn(async (config: (typeof runs)[number]) => {
    runs.push(config);
    if (writeIdeas.fn) {
      writeIdeas.fn(config.ideationType);
      return { success: true, text: '' };
    }
    return { success: false, text: '', error: 'stopped by the test' };
  }),
}));
vi.mock('../ideation-freshness', () => ({
  findUnpulledCommits: vi.fn(async () => ({ upstream: 'origin/main', count: 5, subjects: ['4866a5cb Translate strings'] })),
  unpulledCommitsNote: () => 'CHECKOUT NOTE: 5 behind origin/main',
}));
vi.mock('../ai/prompts/prompt-loader', () => ({ resolvePromptsDir: () => '/prompts' }));

import { AgentQueueManager } from './agent-queue';

let project: string;
beforeEach(() => {
  runs.length = 0;
  writeIdeas.fn = null;
  project = mkdtempSync(path.join(tmpdir(), 'queue-ideation-'));
  const spec = path.join(project, '.auto-claude', 'specs', '007-restrict-telescope');
  mkdirSync(spec, { recursive: true });
  writeFileSync(path.join(spec, 'spec.md'), '# Restrict the Telescope gate\n');
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

// Only what runIdeationRunner touches; anything else is a no-op.
const stub = () => new Proxy({}, { get: (_t, key) => (key === 'generateSpawnId' ? () => 1 : vi.fn()) });

describe('ideation queue context', () => {
  it('gives each category the checkout note and the prior-work note for its type', async () => {
    const queue = new AgentQueueManager(stub() as never, stub() as never, stub() as never, new EventEmitter());

    await queue.startIdeationGeneration('p1', project, { enabledTypes: ['security_hardening', 'code_quality'] } as never);

    expect(runs.map((r) => r.ideationType)).toEqual(['security_hardening', 'code_quality']);
    for (const run of runs) {
      expect(run.checkoutNote).toBe('CHECKOUT NOTE: 5 behind origin/main');
      expect(run.priorWorkNote).toContain('- 007-restrict-telescope: Restrict the Telescope gate');
    }
  });

  it('drops ideas about a disabled area before they are shown, and logs the idea and the area', async () => {
    writeFileSync(path.join(project, '.aperant.json'), JSON.stringify({ disabledAreas: [{ name: 'Error reporting', keywords: ['Sentry'] }] }));
    const dir = path.join(project, '.auto-claude', 'ideation');
    writeIdeas.fn = (type) => {
      mkdirSync(dir, { recursive: true });
      const list = ['Scrub Sentry events', 'Zebra login theme'].map((title, n) => ({ id: `s-${n}`, type, title, description: title, rationale: title }));
      writeFileSync(path.join(dir, `${type}_ideas.json`), JSON.stringify({ [type]: list }));
    };
    const emitter = new EventEmitter();
    const logs: string[] = [];
    const shown: string[] = [];
    emitter.on('ideation-log', (_id: string, line: string) => logs.push(line));
    emitter.on('ideation-type-complete', (_id: string, _type: string, ideas: Array<{ title: string }>) => shown.push(...ideas.map((i) => i.title)));
    const queue = new AgentQueueManager(stub() as never, stub() as never, stub() as never, emitter);

    await queue.startIdeationGeneration('p1', project, { enabledTypes: ['security_hardening'] } as never);

    expect(shown).toEqual(['Zebra login theme']);
    expect(logs.join('')).toContain('Dropped 1 security_hardening idea(s) about a disabled area: "Scrub Sentry events" (Error reporting)');
  });

  it('drops repeats and ideas past the cap before they are shown or saved, and logs them', async () => {
    const dir = path.join(project, '.auto-claude', 'ideation');
    const topics = ['Export payroll rows', 'Zebra login theme', 'Retry failed webhooks', 'Arabic hotkey layout'];
    writeIdeas.fn = (type) => {
      mkdirSync(dir, { recursive: true });
      const list = (type === 'security_hardening' ? ['Restrict the Telescope gate', ...topics] : [topics[0], 'Merge duplicate clients'])
        .map((title, n) => ({ id: `${type}-${n}`, type, title, description: `${title} details`, rationale: title }));
      writeFileSync(path.join(dir, `${type}_ideas.json`), JSON.stringify({ [type]: list }));
    };
    const emitter = new EventEmitter();
    const logs: string[] = [];
    const shown: Record<string, string[]> = {};
    emitter.on('ideation-log', (_id: string, line: string) => logs.push(line));
    emitter.on('ideation-type-complete', (_id: string, type: string, ideas: Array<{ title: string }>) => { shown[type] = ideas.map((i) => i.title); });
    const queue = new AgentQueueManager(stub() as never, stub() as never, stub() as never, emitter);

    await queue.startIdeationGeneration('p1', project, { enabledTypes: ['security_hardening', 'code_quality'] } as never);

    expect(runs[0].maxIdeasPerType).toBe(3);
    expect(runs[1].priorWorkNote).toContain(topics[0]);
    expect(shown).toEqual({ security_hardening: topics.slice(0, 3), code_quality: ['Merge duplicate clients'] });
    const saved = JSON.parse(readFileSync(path.join(dir, 'ideation.json'), 'utf-8')).ideas as Array<{ title: string }>;
    expect(saved.map((i) => i.title).sort()).toEqual([...topics.slice(0, 3), 'Merge duplicate clients'].sort());
    expect(logs.join('')).toContain('Dropped 1 security_hardening idea(s) that repeat existing work: "Restrict the Telescope gate" (task 007-restrict-telescope)');
    expect(logs.join('')).toContain(`past the maximum of 3: "${topics[3]}"`);
  });
});

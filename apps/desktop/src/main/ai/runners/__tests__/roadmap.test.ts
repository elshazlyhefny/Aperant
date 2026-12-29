import { join, resolve } from 'node:path';
import { APICallError } from 'ai';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// =============================================================================
// Mocks — must be declared before any imports that use them
// =============================================================================

const mockStreamText = vi.fn();

vi.mock(import('ai'), async (importOriginal) => ({
  ...await importOriginal(),
  streamText: (...args: unknown[]) => mockStreamText(...args),
}));

const mockCreateSimpleClient = vi.fn();

vi.mock('../../client/factory', () => ({
  createSimpleClient: (...args: unknown[]) => mockCreateSimpleClient(...args),
}));

// zeenha fork: the meter is real; only the file write is captured.
const mockRecordFeatureSession = vi.fn();
vi.mock('../../logging/feature-run-metrics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging/feature-run-metrics')>()),
  recordFeatureSession: (...args: unknown[]) => mockRecordFeatureSession(...args),
}));

// Filesystem mocks
const mockExistsSync = vi.fn();
const mockReadFileSync = vi.fn();
const mockWriteFileSync = vi.fn();
const mockMkdirSync = vi.fn();
const mockRenameSync = vi.fn();
const mockStatSync = vi.fn();

vi.mock('node:fs', () => ({
  existsSync: (...args: unknown[]) => mockExistsSync(...args),
  readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
  writeFileSync: (...args: unknown[]) => mockWriteFileSync(...args),
  mkdirSync: (...args: unknown[]) => mockMkdirSync(...args),
  renameSync: (...args: unknown[]) => mockRenameSync(...args),
  statSync: (...args: unknown[]) => mockStatSync(...args),
}));

// Tool registry mock
const mockGetToolsForAgent = vi.fn().mockReturnValue({});

vi.mock('../../tools/build-registry', () => ({
  buildToolRegistry: () => ({
    getToolsForAgent: (...args: unknown[]) => mockGetToolsForAgent(...args),
  }),
}));

// json-repair used for safeParseJson
vi.mock('../../../utils/json-repair', () => ({
  safeParseJson: (text: string) => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  },
}));

// tryLoadPrompt — return null so inline prompts are used
vi.mock('../../prompts/prompt-loader', () => ({
  tryLoadPrompt: vi.fn().mockReturnValue(null),
}));

// =============================================================================
// Import after mocking
// =============================================================================

import { ROADMAP_EVIDENCE_RULES, runRoadmapGeneration, runnerNotes } from '../roadmap';
import { tryLoadPrompt } from '../../prompts/prompt-loader';
import type { RoadmapConfig, RoadmapStreamEvent } from '../roadmap';

// =============================================================================
// Helpers
// =============================================================================

const fakeModel = { modelId: 'claude-sonnet-test' };

function makeMockClient() {
  return {
    model: fakeModel,
    systemPrompt: '',
    tools: {},
    maxSteps: 30,
  };
}

function makeStream(parts: Array<Record<string, unknown>>) {
  return {
    fullStream: (async function* () {
      for (const part of parts) {
        yield part;
      }
    })(),
  };
}

/** Valid discovery JSON that passes schema validation */
const VALID_DISCOVERY_JSON = JSON.stringify({
  project_name: 'TestProject',
  target_audience: 'Developers',
  product_vision: 'Make coding easier',
  key_features: ['Auth', 'Dashboard'],
  technical_stack: { language: 'TypeScript' },
  constraints: [],
});

/** Valid roadmap JSON that passes schema validation (>=3 features, all required keys) */
const VALID_ROADMAP_JSON = JSON.stringify({
  vision: 'Automate everything',
  target_audience: { primary: 'Developers', secondary: 'QA' },
  phases: [{ id: 'p1', name: 'MVP' }],
  features: [
    {
      id: 'f1', title: 'Feature A', description: 'Desc A', priority: 'high',
      complexity: 'medium', impact: 'high', phase_id: 'p1', status: 'planned',
      acceptance_criteria: [], user_stories: [],
    },
    {
      id: 'f2', title: 'Feature B', description: 'Desc B', priority: 'medium',
      complexity: 'low', impact: 'medium', phase_id: 'p1', status: 'planned',
      acceptance_criteria: [], user_stories: [],
    },
    {
      id: 'f3', title: 'Feature C', description: 'Desc C', priority: 'low',
      complexity: 'high', impact: 'low', phase_id: 'p1', status: 'planned',
      acceptance_criteria: [], user_stories: [],
    },
  ],
});

function baseConfig(overrides: Partial<RoadmapConfig> = {}): RoadmapConfig {
  return {
    projectDir: '/project',
    outputDir: '/project/.auto-claude/roadmap',
    ...overrides,
  };
}

// =============================================================================
// Tests
// =============================================================================

describe('runRoadmapGeneration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateSimpleClient.mockResolvedValue(makeMockClient());
    mockGetToolsForAgent.mockReturnValue({});
    // Output dir exists by default (created by mkdirSync is a no-op)
    mockExistsSync.mockReturnValue(false);
    mockMkdirSync.mockReturnValue(undefined);
    mockStreamText.mockReturnValue(makeStream([]));
    // Files count as written during the run unless a test says otherwise.
    mockStatSync.mockImplementation(() => ({ mtimeMs: Date.now() + 60_000 }));
  });

  // ---------------------------------------------------------------------------
  // Refresh must not succeed on the previous run's files (zeenha fork)
  // ---------------------------------------------------------------------------

  describe('refresh', () => {
    function existingFiles() {
      mockExistsSync.mockReturnValue(true);
      mockReadFileSync.mockImplementation((p: string) =>
        p.endsWith('roadmap_discovery.json') ? VALID_DISCOVERY_JSON : p.endsWith('roadmap.json') ? VALID_ROADMAP_JSON : '{}',
      );
    }

    it('fails when the agent wrote nothing and only the old files are on disk', async () => {
      existingFiles();
      mockStatSync.mockImplementation(() => ({ mtimeMs: Date.now() - 3_600_000 }));

      const result = await runRoadmapGeneration(baseConfig({ refresh: true }));

      expect(result.success).toBe(false);
      expect(result.phases[0].errors.join(' ')).toContain('Discovery file was not updated');
      expect(mockStreamText).toHaveBeenCalledTimes(3); // retried, never accepted the stale file
    });

    it('reports the tool failure that prevented discovery from being updated', async () => {
      existingFiles();
      mockStatSync.mockImplementation(() => ({ mtimeMs: Date.now() - 3_600_000 }));
      mockStreamText.mockReturnValue(makeStream([
        { type: 'tool-error', toolName: 'Write', error: new Error('Permission denied') },
      ]));

      const result = await runRoadmapGeneration(baseConfig({ refresh: true }));

      expect(result.error).toContain('Discovery file was not updated. Write: Permission denied');
    });

    it('reports a permanent model rejection without sending the request again', async () => {
      existingFiles();
      const error = new APICallError({ message: 'Model unavailable for this account', url: 'https://example.com', requestBodyValues: {}, statusCode: 400 });
      mockStreamText.mockReturnValue(makeStream([{ type: 'error', error }]));

      const result = await runRoadmapGeneration(baseConfig({ refresh: true }));

      expect(result.error).toBe('Discovery failed: Attempt 1: Model unavailable for this account');
      expect(mockStreamText).toHaveBeenCalledTimes(1);
    });

    it('succeeds when the agent rewrote both files', async () => {
      existingFiles();

      const result = await runRoadmapGeneration(baseConfig({ refresh: true }));

      expect(result.success).toBe(true);
      expect(mockStreamText).toHaveBeenCalledTimes(2);
    });

    // zeenha fork: usage metering
    it('records each phase session with its tokens in the roadmap folder', async () => {
      existingFiles();
      mockStreamText.mockImplementation(() => makeStream([
        { type: 'tool-call', toolName: 'Read' },
        { type: 'finish-step', usage: { inputTokens: 1000, outputTokens: 50, inputTokenDetails: { cacheReadTokens: 800 } } },
        { type: 'finish', totalUsage: { inputTokens: 1000, outputTokens: 50, inputTokenDetails: { cacheReadTokens: 800, cacheWriteTokens: 20 } } },
      ]));

      await runRoadmapGeneration(baseConfig({ refresh: true }));

      expect(mockRecordFeatureSession).toHaveBeenCalledTimes(2);
      const [discovery, features] = mockRecordFeatureSession.mock.calls.map((call) => call[0]);
      expect(discovery).toMatchObject({
        directory: '/project/.auto-claude/roadmap',
        agentType: 'roadmap_discovery',
        phase: 'roadmap_discovery',
        model: 'claude-sonnet-test',
        outcome: 'completed',
      });
      expect(discovery.meter.tokens()).toEqual({ input: 1000, output: 50, cacheRead: 800, cacheCreation: 20 });
      expect(discovery.meter.steps).toBe(1);
      expect(discovery.meter.toolCalls).toBe(1);
      expect(features).toMatchObject({ phase: 'roadmap_features', outcome: 'completed' });
    });

    it('records a session that threw, with the tokens used before it stopped', async () => {
      existingFiles();
      mockStreamText.mockImplementation(() => ({
        fullStream: (async function* () {
          yield { type: 'finish-step', usage: { inputTokens: 10, outputTokens: 2 } };
          throw new Error('socket hang up');
        })(),
      }));

      await runRoadmapGeneration(baseConfig({ refresh: true }));

      // Discovery is attempted three times; each attempt is one recorded session.
      expect(mockRecordFeatureSession).toHaveBeenCalledTimes(3);
      const first = mockRecordFeatureSession.mock.calls[0][0];
      expect(first).toMatchObject({ phase: 'roadmap_discovery', outcome: 'threw' });
      expect(String(first.error)).toContain('socket hang up');
      expect(first.meter.tokens()).toEqual({ input: 10, output: 2, cacheRead: 0, cacheCreation: 0 });
    });

    it('gives each phase the raised step budget and tells the agent', async () => {
      existingFiles();
      await runRoadmapGeneration(baseConfig({ refresh: true }));
      expect(mockCreateSimpleClient.mock.calls[0][0].maxSteps).toBe(60);
      expect(mockStreamText.mock.calls[0][0].prompt).toContain('at most 60 tool-using steps');
    });

    // zeenha fork: the roadmap re-proposed merged work (2026-11-05)
    it('gives discovery the checkout and prior-work notes, and features those plus the evidence rules', async () => {
      existingFiles();
      await runRoadmapGeneration(baseConfig({
        refresh: true,
        checkoutNote: 'CHECKOUT NOTE: 66 behind origin/main',
        priorWorkNote: '## Work that already exists\n- 044-draft-stock-orders',
      }));

      const [discovery, features] = mockStreamText.mock.calls.map((c) => c[0].system as string);
      expect(discovery).toContain('CHECKOUT NOTE: 66 behind origin/main');
      expect(discovery).toContain('- 044-draft-stock-orders');
      expect(discovery).not.toContain(ROADMAP_EVIDENCE_RULES);
      expect(features).toContain('CHECKOUT NOTE: 66 behind origin/main');
      expect(features).toContain(ROADMAP_EVIDENCE_RULES);
      expect(features).toContain('- 044-draft-stock-orders');
    });

    it('appends the notes to the prompt files too (what the app actually loads)', async () => {
      existingFiles();
      vi.mocked(tryLoadPrompt).mockImplementation((name: string) => `PROMPT FILE ${name}`);
      try {
        await runRoadmapGeneration(baseConfig({ refresh: true, checkoutNote: 'CHECKOUT NOTE', priorWorkNote: 'PRIOR WORK' }));
      } finally {
        vi.mocked(tryLoadPrompt).mockReturnValue(null);
      }
      const [discovery, features] = mockStreamText.mock.calls.map((c) => c[0].system as string);
      expect(discovery).toMatch(/^PROMPT FILE roadmap_discovery[\s\S]*CHECKOUT NOTE[\s\S]*PRIOR WORK/);
      expect(features).toMatch(/^PROMPT FILE roadmap_features[\s\S]*CHECKOUT NOTE[\s\S]*Evidence rules[\s\S]*PRIOR WORK/);
    });

    it('tells both agents about disabled areas and drops new features about them, keeping preserved ones', async () => {
      const feature = (id: string, title: string, status: string) => ({ id, title, description: 'Mentions Sentry', status });
      const roadmap = (features: unknown[]) => JSON.stringify({ ...JSON.parse(VALID_ROADMAP_JSON), features });
      const saved = feature('s1', 'Sentry dashboards', 'planned');
      let onDisk = roadmap([saved]);
      mockExistsSync.mockReturnValue(true);
      mockReadFileSync.mockImplementation((p: string) => {
        if (p.endsWith('.aperant.json')) return JSON.stringify({ disabledAreas: [{ name: 'Error reporting', reason: 'No DSN', keywords: ['Sentry'] }] });
        if (p.endsWith('roadmap_discovery.json')) return VALID_DISCOVERY_JSON;
        return p.endsWith('roadmap.json') ? onDisk : '{}';
      });
      mockStreamText.mockImplementation(({ system }: { system: string }) => {
        if (system.includes(ROADMAP_EVIDENCE_RULES)) {
          onDisk = roadmap([feature('n1', 'Scrub Sentry events', 'under_review'), feature('n2', 'Export', 'under_review'), feature('n3', 'Search', 'under_review')]);
        }
        return makeStream([]);
      });
      const log: string[] = [];

      const result = await runRoadmapGeneration(baseConfig({ refresh: true }), (e) => { if (e.type === 'text-delta') log.push(e.text); });

      expect(result.success).toBe(true);
      for (const [options] of mockStreamText.mock.calls) expect(options.system).toContain('- **Error reporting**: No DSN');
      const written = mockWriteFileSync.mock.calls.filter(([p]) => String(p).includes('roadmap.json.tmp')).at(-1);
      expect(JSON.parse(written?.[1] as string).features.map((f: { id: string }) => f.id)).toEqual(['s1', 'n2', 'n3']);
      expect(log.join('')).toContain('Dropped roadmap feature "Scrub Sentry events": it is about a disabled area (Error reporting)');
      expect(log.join('')).not.toContain('Sentry dashboards');
    });

    it('adds no runner notes when there are none', async () => {
      existingFiles();
      await runRoadmapGeneration(baseConfig({ refresh: true }));
      const [discovery, features] = mockStreamText.mock.calls.map((c) => c[0].system as string);
      expect(discovery).not.toContain('Work that already exists');
      expect(features).toContain(ROADMAP_EVIDENCE_RULES);
      expect(runnerNotes(undefined, ' ', '')).toBe('');
    });
  });

  // ---------------------------------------------------------------------------
  // Successful full pipeline
  // ---------------------------------------------------------------------------

  it('returns success with roadmapPath when both phases succeed', async () => {
    // existsSync: outputDir does not exist initially; discovery file created after phase 1
    let discoveryCreated = false;

    mockExistsSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap')) return true; // outputDir exists
      if (p.endsWith('roadmap_discovery.json') && discoveryCreated) return true;
      if (p.endsWith('roadmap.json') && discoveryCreated) return false; // not yet
      return false;
    });

    // streamText yields nothing — validation happens from file reads
    mockStreamText.mockImplementation(() => {
      discoveryCreated = true; // simulate file being written during stream
      return makeStream([]);
    });

    // readFileSync returns valid JSON for each file
    mockReadFileSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap_discovery.json')) return VALID_DISCOVERY_JSON;
      if (p.endsWith('roadmap.json')) return VALID_ROADMAP_JSON;
      return '{}';
    });

    // After agent runs, both files exist
    mockExistsSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap_discovery.json')) return true;
      if (p.endsWith('roadmap.json')) return true;
      return true; // outputDir, etc.
    });

    const result = await runRoadmapGeneration(baseConfig());

    expect(result.success).toBe(true);
    expect(result.roadmapPath).toContain('roadmap.json');
    expect(result.phases).toHaveLength(2);
    expect(result.phases[0].phase).toBe('discovery');
    expect(result.phases[1].phase).toBe('features');
  });

  // ---------------------------------------------------------------------------
  // Discovery phase failure
  // ---------------------------------------------------------------------------

  it('returns failure when discovery phase fails after all retries', async () => {
    // Discovery file is never created
    mockExistsSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap')) return true; // outputDir exists
      return false; // discovery file never appears
    });

    mockStreamText.mockReturnValue(makeStream([]));

    const result = await runRoadmapGeneration(baseConfig());

    expect(result.success).toBe(false);
    expect(result.error).toContain('Discovery failed');
    expect(result.phases).toHaveLength(1);
    expect(result.phases[0].phase).toBe('discovery');
    expect(result.phases[0].success).toBe(false);
  });

  it('does not run features phase when discovery fails', async () => {
    mockExistsSync.mockReturnValue(false);
    mockStreamText.mockReturnValue(makeStream([]));

    const result = await runRoadmapGeneration(baseConfig());

    // Only 1 phase in result — features was never attempted
    expect(result.phases).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // Features phase failure
  // ---------------------------------------------------------------------------

  it('returns failure when features phase fails (no roadmap.json created)', async () => {
    mockExistsSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap')) return true;
      if (p.endsWith('roadmap_discovery.json')) return true; // discovery succeeded
      if (p.endsWith('project_index.json')) return false;
      return false; // roadmap.json never created
    });

    mockReadFileSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap_discovery.json')) return VALID_DISCOVERY_JSON;
      return '{}';
    });

    mockStreamText.mockReturnValue(makeStream([]));

    const result = await runRoadmapGeneration(baseConfig());

    expect(result.success).toBe(false);
    expect(result.error).toContain('Feature generation failed');
    expect(result.phases).toHaveLength(2);
    expect(result.phases[1].phase).toBe('features');
    expect(result.phases[1].success).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Cache (refresh=false) — skip phases when files already exist
  // ---------------------------------------------------------------------------

  it('skips discovery phase when discovery file already exists and refresh=false', async () => {
    mockExistsSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap')) return true;
      if (p.endsWith('roadmap_discovery.json')) return true; // already exists
      if (p.endsWith('roadmap.json')) return true; // also exists
      return false;
    });

    const result = await runRoadmapGeneration(baseConfig({ refresh: false }));

    // streamText should not have been called since both files exist
    expect(mockStreamText).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Output directory creation
  // ---------------------------------------------------------------------------

  it('creates output directory when it does not exist', async () => {
    mockExistsSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap') && !p.includes('.json')) return false; // dir does not exist
      return false;
    });
    mockStreamText.mockReturnValue(makeStream([]));

    await runRoadmapGeneration(baseConfig({ outputDir: '/project/.auto-claude/roadmap' }));

    expect(mockMkdirSync).toHaveBeenCalledWith(
      expect.stringContaining('roadmap'),
      expect.objectContaining({ recursive: true }),
    );
  });

  it('confines Write to outputDir via the tool context', async () => {
    mockStreamText.mockReturnValue(makeStream([]));
    const config = baseConfig({ outputDir: '/project/.auto-claude/roadmap' });

    await runRoadmapGeneration(config);

    const ctx = mockGetToolsForAgent.mock.calls[0][1];
    expect(ctx.writeRoot).toBe(config.outputDir);
  });

  it('writes the project index before discovery and supplies the shell security profile', async () => {
    const projectDir = resolve('roadmap-test-project');
    const outputDir = join(projectDir, '.auto-claude', 'roadmap');
    const indexPath = join(outputDir, 'project_index.json');

    await runRoadmapGeneration(baseConfig({ projectDir, outputDir }));

    expect(mockRenameSync).toHaveBeenCalledWith(expect.any(String), indexPath);
    expect(mockRenameSync.mock.invocationCallOrder[0]).toBeLessThan(mockStreamText.mock.invocationCallOrder[0]);
    expect(mockStreamText.mock.calls[0][0].system).toContain(indexPath);
    expect(mockGetToolsForAgent.mock.calls[0][1].securityProfile.getAllAllowedCommands()).toBeInstanceOf(Set);
  });

  // ---------------------------------------------------------------------------
  // Streaming events
  // ---------------------------------------------------------------------------

  it('emits phase-start and phase-complete events for both phases', async () => {
    // Make discovery succeed via cached file
    mockExistsSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap')) return true;
      if (p.endsWith('roadmap_discovery.json')) return true;
      if (p.endsWith('roadmap.json')) return true;
      return false;
    });

    const events: RoadmapStreamEvent[] = [];
    await runRoadmapGeneration(baseConfig({ refresh: false }), (e) => events.push(e));

    const phaseStartEvents = events.filter((e) => e.type === 'phase-start');
    const phaseCompleteEvents = events.filter((e) => e.type === 'phase-complete');

    expect(phaseStartEvents).toHaveLength(2);
    expect(phaseCompleteEvents).toHaveLength(2);
    expect((phaseStartEvents[0] as { type: string; phase: string }).phase).toBe('discovery');
    expect((phaseStartEvents[1] as { type: string; phase: string }).phase).toBe('features');
  });

  it('forwards text-delta events from stream to callback', async () => {
    mockExistsSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap_discovery.json')) return true;
      if (p.endsWith('roadmap.json')) return true;
      return true;
    });

    const events: RoadmapStreamEvent[] = [];
    await runRoadmapGeneration(baseConfig({ refresh: false }), (e) => events.push(e));

    // Since files exist and refresh=false, streamText is never called and no text-delta fires
    // This confirms the caching path works correctly
    const textEvents = events.filter((e) => e.type === 'text-delta');
    expect(textEvents).toHaveLength(0);
  });

  it('forwards text-delta from active streamText run when discovery must be generated', async () => {
    // outputDir exists, but discovery file does not (first attempt)
    // After first streamText run, discovery file appears
    let callCount = 0;
    mockExistsSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap') && !p.includes('.json')) return true;
      if (p.endsWith('roadmap_discovery.json')) return callCount > 0;
      return false;
    });

    mockReadFileSync.mockReturnValue(VALID_DISCOVERY_JSON);

    mockStreamText.mockImplementation(() => {
      callCount++;
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', text: 'Analyzing project...' };
        })(),
      };
    });

    const events: RoadmapStreamEvent[] = [];
    await runRoadmapGeneration(baseConfig(), (e) => events.push(e));

    const textEvents = events.filter((e) => e.type === 'text-delta');
    expect(textEvents.length).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------------
  // Client configuration
  // ---------------------------------------------------------------------------

  it('uses sonnet and medium thinking level by default', async () => {
    mockExistsSync.mockReturnValue(false);
    mockStreamText.mockReturnValue(makeStream([]));

    await runRoadmapGeneration(baseConfig());

    const clientArgs = mockCreateSimpleClient.mock.calls[0][0];
    expect(clientArgs.modelShorthand).toBe('sonnet');
    expect(clientArgs.thinkingLevel).toBe('medium');
  });

  it('accepts custom modelShorthand and thinkingLevel', async () => {
    mockExistsSync.mockReturnValue(false);
    mockStreamText.mockReturnValue(makeStream([]));

    await runRoadmapGeneration(baseConfig({ modelShorthand: 'haiku', thinkingLevel: 'low' }));

    const clientArgs = mockCreateSimpleClient.mock.calls[0][0];
    expect(clientArgs.modelShorthand).toBe('haiku');
    expect(clientArgs.thinkingLevel).toBe('low');
  });

  it('uses default outputDir when not provided', async () => {
    mockExistsSync.mockReturnValue(false);
    mockStreamText.mockReturnValue(makeStream([]));

    await runRoadmapGeneration({ projectDir: '/my/project' });

    // mkdirSync should have been called with the default path
    expect(mockMkdirSync).toHaveBeenCalledWith(
      expect.stringContaining('.auto-claude'),
      expect.anything(),
    );
  });

  // ---------------------------------------------------------------------------
  // Error handling — streamText throws
  // ---------------------------------------------------------------------------

  it('records error in phase when streamText throws during discovery', async () => {
    mockExistsSync.mockImplementation((p: string) => {
      if (p.endsWith('roadmap') && !p.includes('.json')) return true;
      return false;
    });

    mockStreamText.mockImplementation(() => {
      return {
        // biome-ignore lint/correctness/useYield: intentionally throwing before yield to test error path
        fullStream: (async function* () {
          throw new Error('network failure');
        })(),
      };
    });

    const result = await runRoadmapGeneration(baseConfig());

    expect(result.success).toBe(false);
    expect(result.phases[0].errors.length).toBeGreaterThan(0);
  });
});

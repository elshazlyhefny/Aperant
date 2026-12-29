/**
 * Roadmap Runner
 * ==============
 *
 * AI-powered roadmap generation using Vercel AI SDK.
 * See apps/desktop/src/main/ai/runners/roadmap.ts for the TypeScript implementation.
 *
 * Multi-step process: project discovery → feature generation → roadmap synthesis.
 * Uses `createSimpleClient()` with read-only tools and streaming.
 */

import { APICallError, stepCountIs } from 'ai';
import { streamText } from '../claude-code/sdk';
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { createSimpleClient } from '../client/factory';
import type { SimpleClientResult } from '../client/types';
import { buildProjectIndex } from '../project/project-indexer';
import { assertNotProtectedPath } from '../security/path-containment';
import { getSecurityProfile } from '../security/security-profile';
import { assertWriteAllowed } from '../security/write-guard';
import { buildToolRegistry } from '../tools/build-registry';
import type { ToolContext } from '../tools/types';
import type { ModelShorthand, ThinkingLevel } from '../config/types';
import { type DisabledArea, readProjectRepoConfig } from '../worktree/project-repo-config';
import { disabledAreasNote, findDisabledArea } from '../../disabled-areas';
import { writeFileAtomicSync } from '../../utils/atomic-file';
import { safeParseJson } from '../../utils/json-repair';
import { tryLoadPrompt } from '../prompts/prompt-loader';
import { StreamUsageMeter, modelLabel, recordFeatureSession } from '../logging/feature-run-metrics';

// =============================================================================
// Constants
// =============================================================================

const MAX_RETRIES = 3;

/**
 * Maximum agentic steps per phase. zeenha fork: 30 was the budget that left
 * the ideation agents stopped before writing anything on a large repository.
 */
export const MAX_STEPS_PER_PHASE = 60;

/** Tell the agent its budget, so it writes the output file before running out. */
const STEP_BUDGET_NOTE = ` You have at most ${MAX_STEPS_PER_PHASE} tool-using steps: keep exploration focused and write the output file well before you run out.`;

/**
 * Whether `file` was written during this attempt. On a refresh the previous
 * run's file is still on disk, and validating it reported success for an
 * agent that wrote nothing (stopped by its step limit, or failed).
 */
/**
 * zeenha fork: what the feature agent must check before it proposes anything
 * (the ideation agents got these rules on 2026-10-27; the roadmap never did).
 */
export const ROADMAP_EVIDENCE_RULES = `## Evidence rules
- The roadmap is for work that does NOT exist yet. Before you add a feature, search for it: grep the code for its key nouns, read the matching docs, and run \`git log --oneline -i --grep=<keyword>\` on the project. If it is already built, leave it out. If part is built, scope the feature to the missing part and name what exists (path, task id or commit) in the rationale.
- Grep for every file, class, route, config key or command you name before you cite it, and cite only names you found.
- Before you propose changing how something is designed, look for a comment or doc that records why it is that way, and answer it in the rationale.`;

/** The runner's own sections, appended to a phase's prompt. Empty parts are dropped. */
export function runnerNotes(...notes: (string | undefined)[]): string {
  const present = notes.filter((n): n is string => Boolean(n?.trim()));
  return present.length ? `\n\n${present.join('\n\n')}\n` : '';
}

export function writtenSince(file: string, startedAt: number): boolean {
  try {
    return statSync(file).mtimeMs >= startedAt - 1000;
  } catch {
    return false;
  }
}

// =============================================================================
// Types
// =============================================================================

/** Configuration for roadmap generation */
export interface RoadmapConfig {
  /** Project directory path */
  projectDir: string;
  /** Output directory for roadmap files (defaults to .auto-claude/roadmap/) */
  outputDir?: string;
  /** Model shorthand (defaults to 'sonnet') */
  modelShorthand?: ModelShorthand;
  /** Thinking level (defaults to 'medium') */
  thinkingLevel?: ThinkingLevel;
  /** Whether to refresh existing data */
  refresh?: boolean;
  /** Whether to enable competitor analysis */
  enableCompetitorAnalysis?: boolean;
  /** Abort signal for cancellation */
  abortSignal?: AbortSignal;
  /** zeenha fork: what the checkout is missing from its upstream, when it could not be updated */
  checkoutNote?: string;
  /** zeenha fork: the project's task specs and ideation ideas */
  priorWorkNote?: string;
}

/** Result of a roadmap phase */
export interface RoadmapPhaseResult {
  /** Phase name */
  phase: string;
  /** Whether the phase succeeded */
  success: boolean;
  /** Output files created */
  outputs: string[];
  /** Errors encountered */
  errors: string[];
}

/** Result of the full roadmap generation */
export interface RoadmapResult {
  /** Whether generation succeeded */
  success: boolean;
  /** Phase results */
  phases: RoadmapPhaseResult[];
  /** Path to the generated roadmap file */
  roadmapPath?: string;
  /** Error message if failed */
  error?: string;
}

/** Callback for streaming events from the roadmap runner */
export type RoadmapStreamCallback = (event: RoadmapStreamEvent) => void;

/** Events emitted during roadmap generation */
export type RoadmapStreamEvent =
  | { type: 'phase-start'; phase: string }
  | { type: 'phase-complete'; phase: string; success: boolean }
  | { type: 'text-delta'; text: string }
  | { type: 'tool-use'; name: string }
  | { type: 'error'; error: string };

/** zeenha fork: where and as what one roadmap session's usage is recorded. */
interface RoadmapMetricsContext {
  directory: string;
  phase: 'roadmap_discovery' | 'roadmap_features';
  client: SimpleClientResult;
}

async function streamRoadmapAttempt(
  options: Parameters<typeof streamText>[0],
  onStream?: RoadmapStreamCallback,
  metrics?: RoadmapMetricsContext,
): Promise<string | undefined> {
  // zeenha fork: record what the session used, however it ends.
  const meter = new StreamUsageMeter();
  const startedAt = new Date();
  let thrown: unknown;
  let reported: string | undefined;
  try {
    reported = await consumeRoadmapStream(options, meter, onStream);
    return reported;
  } catch (error) {
    thrown = error;
    throw error;
  } finally {
    if (metrics) {
      recordFeatureSession({
        directory: metrics.directory,
        agentType: metrics.phase,
        phase: metrics.phase,
        model: modelLabel(metrics.client),
        thinkingLevel: metrics.client.thinkingLevel,
        startedAt,
        meter,
        outcome: thrown !== undefined ? 'threw' : reported ? 'error' : 'completed',
        error: thrown ?? reported,
      });
    }
  }
}

async function consumeRoadmapStream(
  options: Parameters<typeof streamText>[0],
  meter: StreamUsageMeter,
  onStream?: RoadmapStreamCallback,
): Promise<string | undefined> {
  let toolError: string | undefined;
  let streamError: string | undefined;
  for await (const part of streamText(options).fullStream) {
    meter.observe(part);
    switch (part.type) {
      case 'text-delta':
        onStream?.({ type: 'text-delta', text: part.text });
        break;
      case 'tool-call':
        onStream?.({ type: 'tool-use', name: part.toolName });
        break;
      case 'error':
        streamError = part.error instanceof Error ? part.error.message : String(part.error);
        onStream?.({ type: 'error', error: streamError });
        if (APICallError.isInstance(part.error) && !part.error.isRetryable) throw part.error;
        break;
      case 'tool-error': {
        const message = part.error instanceof Error ? part.error.message : String(part.error);
        toolError = `${part.toolName}: ${message}`;
        onStream?.({ type: 'error', error: toolError });
        break;
      }
    }
  }
  return streamError ?? toolError;
}

// =============================================================================
// Discovery Phase
// =============================================================================

/**
 * Run the discovery phase — analyze project and determine audience/vision.
 * Mirrors Python's `DiscoveryPhase.execute()`.
 */
async function runDiscoveryPhase(
  projectDir: string,
  outputDir: string,
  refresh: boolean,
  client: SimpleClientResult,
  abortSignal?: AbortSignal,
  onStream?: RoadmapStreamCallback,
  notes = '',
): Promise<RoadmapPhaseResult> {
  const discoveryFile = join(outputDir, 'roadmap_discovery.json');
  const projectIndexFile = join(outputDir, 'project_index.json');

  if (existsSync(discoveryFile) && !refresh) {
    return { phase: 'discovery', success: true, outputs: [discoveryFile], errors: [] };
  }

  const errors: string[] = [];

  // Load the full prompt file with JSON schema; fall back to inline prompt
  const loadedDiscoveryPrompt = tryLoadPrompt('roadmap_discovery');

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    abortSignal?.throwIfAborted();
    const contextBlock = `\n\n---\n\n## CONTEXT (injected by runner)\n\n**Project Directory**: ${projectDir}\n**Project Index**: ${projectIndexFile}\n**Output Directory**: ${outputDir}\n**Output File**: ${discoveryFile}\n\nUse the paths above when reading input files and writing output.${notes}`;

    const prompt = loadedDiscoveryPrompt
      ? loadedDiscoveryPrompt + contextBlock
      : `You are a project analyst. Analyze the project and create a discovery document.

**Project Index**: ${projectIndexFile}
**Output Directory**: ${outputDir}
**Output File**: ${discoveryFile}

IMPORTANT: This runs NON-INTERACTIVELY. Do NOT ask questions or wait for user input.

Your task:
1. Analyze the project (read README, code structure, key files)
2. Infer target audience, vision, and constraints from your analysis
3. IMMEDIATELY create ${discoveryFile} with your findings as valid JSON

The JSON must contain at minimum: project_name, target_audience, product_vision, key_features, technical_stack, and constraints.

Do NOT ask questions. Make educated inferences and create the file.${notes}`;

    const discoveryUserPrompt = `Analyze the project and create the discovery document. Use the available tools to explore the codebase, then write your findings as JSON to the output file specified in the context above.${STEP_BUDGET_NOTE}`;

    const attemptStartedAt = Date.now();
    try {
      const attemptError = await streamRoadmapAttempt({
        model: client.model,
        system: prompt,
        prompt: discoveryUserPrompt,
        tools: client.tools,
        stopWhen: stepCountIs(client.maxSteps),
        abortSignal,

      }, onStream, { directory: outputDir, phase: 'roadmap_discovery', client });

      // Validate output (only a file written by this attempt counts)
      if (existsSync(discoveryFile) && !writtenSince(discoveryFile, attemptStartedAt)) {
        errors.push(`Attempt ${attempt + 1}: Discovery file was not updated${attemptError ? `. ${attemptError}` : ''}`);
      } else if (existsSync(discoveryFile)) {
        const data = safeParseJson<Record<string, unknown>>(readFileSync(discoveryFile, 'utf-8'));
        if (data) {
          const required = ['project_name', 'target_audience', 'product_vision'];
          const missing = required.filter((k) => !(k in data));
          if (missing.length === 0) {
            return { phase: 'discovery', success: true, outputs: [discoveryFile], errors: [] };
          }
          errors.push(`Attempt ${attempt + 1}: Missing fields: ${missing.join(', ')}`);
        } else {
          errors.push(`Attempt ${attempt + 1}: Invalid JSON in discovery file`);
        }
      } else {
        errors.push(`Attempt ${attempt + 1}: Discovery file was not created${attemptError ? `. ${attemptError}` : ''}`);
      }
    } catch (error) {
      errors.push(`Attempt ${attempt + 1}: ${error instanceof Error ? error.message : String(error)}`);
      if (APICallError.isInstance(error) && !error.isRetryable) break;
    }
  }

  return { phase: 'discovery', success: false, outputs: [], errors };
}

// =============================================================================
// Features Phase
// =============================================================================

/**
 * Run the features phase — generate and prioritize roadmap features.
 * Mirrors Python's `FeaturesPhase.execute()`.
 */
async function runFeaturesPhase(
  projectDir: string,
  outputDir: string,
  refresh: boolean,
  client: SimpleClientResult,
  abortSignal?: AbortSignal,
  onStream?: RoadmapStreamCallback,
  notes = '',
  disabledAreas?: readonly DisabledArea[],
): Promise<RoadmapPhaseResult> {
  const roadmapFile = join(outputDir, 'roadmap.json');
  const discoveryFile = join(outputDir, 'roadmap_discovery.json');
  const projectIndexFile = join(outputDir, 'project_index.json');

  if (!existsSync(discoveryFile)) {
    return { phase: 'features', success: false, outputs: [], errors: ['Discovery file not found'] };
  }

  if (existsSync(roadmapFile) && !refresh) {
    return { phase: 'features', success: true, outputs: [roadmapFile], errors: [] };
  }

  // Load preserved features before agent potentially overwrites
  const preservedFeatures = loadPreservedFeatures(roadmapFile);

  const errors: string[] = [];

  // Load the full prompt file with JSON schema; fall back to inline prompt
  const loadedFeaturesPrompt = tryLoadPrompt('roadmap_features');

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    abortSignal?.throwIfAborted();
    let preservedSection = '';
    if (preservedFeatures.length > 0) {
      const preservedInfo = preservedFeatures
        .map((f) => `  - ${(f as Record<string, string>).id ?? 'unknown'}: ${(f as Record<string, string>).title ?? 'Untitled'}`)
        .join('\n');
      preservedSection = `\n**EXISTING FEATURES TO PRESERVE** (DO NOT regenerate these):
The following ${preservedFeatures.length} features already exist and will be preserved.
Generate NEW features that complement these, do not duplicate them:
${preservedInfo}\n`;
    }
    const featuresContextBlock = `\n\n---\n\n## CONTEXT (injected by runner)\n\n**Discovery File**: ${discoveryFile}\n**Project Index**: ${projectIndexFile}\n**Output File**: ${roadmapFile}\n${preservedSection}\nUse the paths above when reading input files and writing output. Write the complete roadmap JSON to the Output File path.${notes}`;

    const prompt = loadedFeaturesPrompt
      ? loadedFeaturesPrompt + featuresContextBlock
      : `You are a product strategist. Generate a roadmap with prioritized features.

**Discovery File**: ${discoveryFile}
**Project Index**: ${projectIndexFile}
**Output File**: ${roadmapFile}
${preservedSection}
Based on the discovery data:
1. Read the discovery file to understand the project
2. Generate features that address user pain points
3. Prioritize using MoSCoW framework
4. Organize into phases
5. Create milestones
6. Map dependencies

Output the complete roadmap as valid JSON to ${roadmapFile}.
The JSON must contain: vision, target_audience (object with "primary" key), phases (array), and features (array with at least 3 items each with id, title, description, priority, complexity, impact, phase_id, status, acceptance_criteria, and user_stories).${notes}`;

    const featuresUserPrompt = `Read the discovery data and generate a complete roadmap with prioritized features. Write the roadmap JSON to the output file specified in the context above.${STEP_BUDGET_NOTE}`;

    const attemptStartedAt = Date.now();
    try {
      const attemptError = await streamRoadmapAttempt({
        model: client.model,
        system: prompt,
        prompt: featuresUserPrompt,
        tools: client.tools,
        stopWhen: stepCountIs(client.maxSteps),
        abortSignal,

      }, onStream, { directory: outputDir, phase: 'roadmap_features', client });

      // Validate and merge — read/write through fd to avoid TOCTOU
      let roadmapRaw: string | null = null;
      try {
        roadmapRaw = readFileSync(roadmapFile, 'utf-8');
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (roadmapRaw !== null && !writtenSince(roadmapFile, attemptStartedAt)) {
        errors.push(`Attempt ${attempt + 1}: Roadmap file was not updated${attemptError ? `. ${attemptError}` : ''}`);
      } else if (roadmapRaw !== null) {
        const data = safeParseJson<Record<string, unknown>>(roadmapRaw);
        if (data) {
          const required = ['phases', 'features', 'vision', 'target_audience'];
          const missing = required.filter((k) => !(k in data));
          const featureCount = ((data.features as unknown[]) ?? []).length;

          const targetAudience = data.target_audience;
          if (typeof targetAudience !== 'object' || targetAudience === null || !(targetAudience as Record<string, unknown>).primary) {
            missing.push('target_audience.primary');
          }

          if (missing.length === 0 && featureCount >= 3) {
            // Merge preserved features — atomic write via temp file + rename
            const generated = data.features as Record<string, unknown>[];
            const all = mergeFeatures(generated, preservedFeatures);
            // zeenha fork: new features about a disabled area are dropped; preserved ones are the user's.
            const features = all.filter((feature) => {
              if (preservedFeatures.includes(feature)) return true;
              const title = String(feature.title ?? '');
              const area = findDisabledArea({ title }, disabledAreas);
              if (area) onStream?.({ type: 'text-delta', text: `\nDropped roadmap feature "${title}": it is about a disabled area (${area.name})\n` });
              return !area;
            });
            if (preservedFeatures.length > 0 || features.length < all.length) {
              data.features = features;
              const merged = JSON.stringify(data, null, 2);
              const tmpFile = `${roadmapFile}.tmp.${process.pid}`;
              writeFileSync(tmpFile, merged, 'utf-8');
              renameSync(tmpFile, roadmapFile);
            }
            return { phase: 'features', success: true, outputs: [roadmapFile], errors: [] };
          }
          errors.push(`Attempt ${attempt + 1}: Missing fields or too few features (${featureCount})`);
        } else {
          errors.push(`Attempt ${attempt + 1}: Invalid JSON in roadmap file`);
        }
      } else {
        errors.push(`Attempt ${attempt + 1}: Roadmap file was not created${attemptError ? `. ${attemptError}` : ''}`);
      }
    } catch (error) {
      errors.push(`Attempt ${attempt + 1}: ${error instanceof Error ? error.message : String(error)}`);
      if (APICallError.isInstance(error) && !error.isRetryable) break;
    }
  }

  return { phase: 'features', success: false, outputs: [], errors };
}

// =============================================================================
// Feature Preservation Helpers
// =============================================================================

/**
 * Load features from existing roadmap that should be preserved.
 * Preserves features with status planned/in_progress/done, linked specs, or internal source.
 */
function loadPreservedFeatures(roadmapFile: string): Record<string, unknown>[] {
  if (!existsSync(roadmapFile)) return [];

  const data = safeParseJson<Record<string, unknown>>(readFileSync(roadmapFile, 'utf-8'));
  if (!data) return [];

  const features: Record<string, unknown>[] = (data.features as Record<string, unknown>[]) ?? [];

  return features.filter((feature) => {
    const status = feature.status as string | undefined;
    const hasLinkedSpec = Boolean(feature.linked_spec_id);
    const source = feature.source as Record<string, unknown> | undefined;
    const isInternal = typeof source === 'object' && source !== null && source.provider === 'internal';

    return (
      status === 'planned' || status === 'in_progress' || status === 'done' ||
      hasLinkedSpec || isInternal
    );
  });
}

/**
 * Merge new AI-generated features with preserved features.
 * Preserved features take priority; deduplicates by ID and title.
 */
function mergeFeatures(
  newFeatures: Record<string, unknown>[],
  preserved: Record<string, unknown>[],
): Record<string, unknown>[] {
  if (preserved.length === 0) return newFeatures;

  const preservedIds = new Set(
    preserved.filter((f) => f.id).map((f) => f.id as string),
  );
  const preservedTitles = new Set(
    preserved
      .filter((f) => f.title)
      .map((f) => (f.title as string).trim().toLowerCase()),
  );

  const merged = [...preserved];
  for (const feature of newFeatures) {
    const id = feature.id as string | undefined;
    const title = ((feature.title as string) ?? '').trim().toLowerCase();

    if (id && preservedIds.has(id)) continue;
    if (title && preservedTitles.has(title)) continue;
    merged.push(feature);
  }

  return merged;
}

// =============================================================================
// Roadmap Runner (Main Entry Point)
// =============================================================================

/**
 * Run the complete roadmap generation process.
 *
 * Multi-phase pipeline:
 * 1. Discovery — analyze project, infer audience and vision
 * 2. Features — generate and prioritize roadmap features
 *
 * @param config - Roadmap generation configuration
 * @param onStream - Optional callback for streaming events
 * @returns Roadmap generation result
 */
export async function runRoadmapGeneration(
  config: RoadmapConfig,
  onStream?: RoadmapStreamCallback,
): Promise<RoadmapResult> {
  const {
    projectDir,
    modelShorthand = 'sonnet',
    thinkingLevel = 'medium',
    refresh = false,
    abortSignal,
    checkoutNote,
    priorWorkNote,
  } = config;

  const outputDir = config.outputDir ?? join(projectDir, '.auto-claude', 'roadmap');
  abortSignal?.throwIfAborted();

  // Ensure output directory exists
  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }

  // Create tool context for read-only tools + Write
  const toolContext: ToolContext = {
    cwd: projectDir,
    projectDir,
    specDir: join(projectDir, '.auto-claude', 'specs'),
    securityProfile: getSecurityProfile(projectDir),
    abortSignal,
    // Write/Edit are confined to the output directory
    writeRoot: outputDir,
  };

  if (refresh || !existsSync(join(outputDir, 'roadmap_discovery.json')) || !existsSync(join(outputDir, 'roadmap.json'))) {
    const { resolvedPath } = assertWriteAllowed(join(outputDir, 'project_index.json'), toolContext);
    assertNotProtectedPath(resolvedPath);
    const projectIndex = buildProjectIndex(projectDir);
    writeFileAtomicSync(resolvedPath, JSON.stringify(projectIndex, null, 2));
  }

  const registry = buildToolRegistry();
  const tools = registry.getToolsForAgent('roadmap_discovery', toolContext);

  const client = await createSimpleClient({
    systemPrompt: '',
    modelShorthand,
    thinkingLevel,
    maxSteps: MAX_STEPS_PER_PHASE,
    tools,
  });

  const phases: RoadmapPhaseResult[] = [];
  const { disabledAreas } = readProjectRepoConfig(projectDir);
  const disabledNote = disabledAreasNote(disabledAreas);

  // Phase 1: Discovery
  onStream?.({ type: 'phase-start', phase: 'discovery' });
  const discoveryResult = await runDiscoveryPhase(
    projectDir, outputDir, refresh, client, abortSignal, onStream,
    runnerNotes(checkoutNote, disabledNote, priorWorkNote),
  );
  phases.push(discoveryResult);
  onStream?.({ type: 'phase-complete', phase: 'discovery', success: discoveryResult.success });

  if (!discoveryResult.success) {
    return {
      success: false,
      phases,
      error: `Discovery failed: ${discoveryResult.errors.join('; ')}`,
    };
  }

  // Phase 2: Feature Generation
  onStream?.({ type: 'phase-start', phase: 'features' });
  const featuresResult = await runFeaturesPhase(
    projectDir, outputDir, refresh, client, abortSignal, onStream,
    runnerNotes(checkoutNote, ROADMAP_EVIDENCE_RULES, disabledNote, priorWorkNote),
    disabledAreas,
  );
  phases.push(featuresResult);
  onStream?.({ type: 'phase-complete', phase: 'features', success: featuresResult.success });

  if (!featuresResult.success) {
    return {
      success: false,
      phases,
      error: `Feature generation failed: ${featuresResult.errors.join('; ')}`,
    };
  }

  const roadmapPath = join(outputDir, 'roadmap.json');
  return {
    success: true,
    phases,
    roadmapPath,
  };
}

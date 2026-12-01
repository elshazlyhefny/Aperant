/**
 * Session Continuation
 * ====================
 *
 * Wraps `runAgentSession()` to enable context-window-aware continuation.
 * When a session hits the 90% context window threshold, the conversation is
 * compacted into a summary and a fresh session resumes where the previous left off.
 *
 * Architecture:
 * - `runContinuableSession()` loops over `runAgentSession()` calls
 * - On `context_window` outcome: compact messages → inject summary → re-run
 * - On any other outcome: return merged result
 * - `maxContinuations` (default 5) prevents infinite loops
 *
 * The orchestration layer (`BuildOrchestrator`, `QALoop`) doesn't know about
 * continuations — they call `runSingleSession()` which uses this wrapper.
 */

import { generateText } from 'ai';

import { buildThinkingProviderOptions } from '../config/types';
import { runAgentSession } from './runner';
import type { RunnerOptions } from './runner';
import { tokenBudgetError } from './token-budget';
import type { SessionConfig, SessionResult, SessionMessage, TokenUsage } from './types';
import { addTokenUsage, readTokenUsage } from './usage';

// =============================================================================
// Constants
// =============================================================================

/** Maximum number of continuations before hard-stopping */
const DEFAULT_MAX_CONTINUATIONS = 5;

/** Maximum characters of conversation to send for summarization */
const MAX_SUMMARY_INPUT_CHARS = 30_000;
const MAX_SUMMARY_KICKOFF_CHARS = 4_000;

/** Target summary length in words */
const SUMMARY_TARGET_WORDS = 800;

/** Fallback: raw truncation length if summarization fails */
const RAW_TRUNCATION_CHARS = 3000;

const SUMMARIZER_SYSTEM_PROMPT =
  'You are a concise technical summarizer. Given a conversation between an AI agent ' +
  'and its tools, extract the key information needed to continue the work. Focus on: ' +
  'what has been accomplished, what files were modified, what remains to be done, ' +
  'and any critical decisions or findings. Use bullet points. Be thorough but concise.';

// =============================================================================
// Types
// =============================================================================

/**
 * Configuration for the continuation wrapper.
 */
export interface ContinuationConfig {
  /** Maximum number of continuations (default 5) */
  maxContinuations?: number;
  /** Context window limit in tokens (from model metadata) */
  contextWindowLimit: number;
}

/**
 * Extended result from a continuable session.
 */
export interface ContinuationResult extends SessionResult {
  /** Number of continuations performed (0 = no continuation needed) */
  continuationCount: number;
  /** Cumulative token usage across all continuations */
  cumulativeUsage: TokenUsage;
}

// =============================================================================
// Core Function
// =============================================================================

/**
 * Run an agent session with automatic continuation on context window exhaustion.
 *
 * When the underlying session returns `outcome: 'context_window'`, this wrapper:
 * 1. Compacts the conversation messages into a summary
 * 2. Creates a continuation message with the summary
 * 3. Starts a fresh session with the summary as initial context
 * 4. Repeats until the session completes or max continuations is reached
 *
 * @param config - Session configuration (model, prompts, tools, limits)
 * @param options - Runner options (event callback, auth refresh, tools)
 * @param continuationConfig - Continuation-specific settings
 * @returns ContinuationResult with merged usage and continuation count
 */
export async function runContinuableSession(
  config: SessionConfig,
  options: RunnerOptions = {},
  continuationConfig: ContinuationConfig,
): Promise<ContinuationResult> {
  const maxContinuations = continuationConfig.maxContinuations ?? DEFAULT_MAX_CONTINUATIONS;

  let currentConfig = {
    ...config,
    contextWindowLimit: config.contextWindowLimit ?? continuationConfig.contextWindowLimit,
  };
  let continuationCount = 0;
  let totalStepsExecuted = 0;
  let totalToolCallCount = 0;
  let totalDurationMs = 0;
  const cumulativeUsage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };
  const finish = (result: SessionResult): ContinuationResult => ({
    ...result,
    stepsExecuted: totalStepsExecuted,
    toolCallCount: totalToolCallCount,
    durationMs: totalDurationMs,
    usage: cumulativeUsage,
    continuationCount,
    cumulativeUsage,
  });
  const budget = config.tokenBudget;
  const checkInterruption = (result: SessionResult): ContinuationResult | undefined => {
    if (config.abortSignal?.aborted) return finish({ ...result, outcome: 'cancelled' });
    if (budget?.isExceeded()) {
      return finish({ ...result, outcome: 'cancelled', error: tokenBudgetError(budget.snapshot()) });
    }
    return undefined;
  };

  // Continuation loop
  for (let i = 0; i <= maxContinuations; i++) {
    const result = await runAgentSession(currentConfig, options);

    // Accumulate metrics
    totalStepsExecuted += result.stepsExecuted;
    totalToolCallCount += result.toolCallCount;
    totalDurationMs += result.durationMs;
    addTokenUsage(cumulativeUsage, result.usage);

    // If not a context window outcome, we're done. A token_budget cancellation
    // also lands here and is returned as-is, never continued.
    if (result.outcome !== 'context_window') return finish(result);

    const stopped = checkInterruption(result);
    if (stopped) return stopped;
    if (i >= maxContinuations) return finish(result);

    const compactionStarted = Date.now();
    const { summary, usage } = await compactSessionMessages(result.messages, currentConfig);
    totalDurationMs += Date.now() - compactionStarted;
    if (usage) {
      addTokenUsage(cumulativeUsage, usage);
      budget?.commitSegment(usage);
    }
    const stoppedAfterCompaction = checkInterruption(result);
    if (stoppedAfterCompaction) return stoppedAfterCompaction;

    continuationCount++;
    const continuationMessage: SessionMessage = {
      role: 'user',
      content: buildContinuationPrompt(summary, continuationCount),
    };

    // Create a fresh config with the continuation message
    currentConfig = {
      ...currentConfig,
      initialMessages: [continuationMessage],
    };
  }

  // Should not reach here, but guard against it
  return {
    outcome: 'completed',
    stepsExecuted: totalStepsExecuted,
    toolCallCount: totalToolCallCount,
    durationMs: totalDurationMs,
    usage: cumulativeUsage,
    messages: [],
    error: undefined,
    continuationCount,
    cumulativeUsage,
  };
}

// =============================================================================
// Message Compaction
// =============================================================================

/**
 * Compact session messages into a summary for continuation.
 * Uses the same model and credentials as the interrupted session.
 * Falls back to raw truncation if the summarization call fails.
 */
async function compactSessionMessages(
  messages: SessionMessage[],
  config: SessionConfig,
): Promise<{ summary: string; usage?: TokenUsage }> {
  try {
    const prompt =
      `Summarize this AI agent conversation in approximately ${SUMMARY_TARGET_WORDS} words.\n\n` +
      `Focus on:\n` +
      `- What tasks/subtasks have been completed\n` +
      `- What files were created, modified, or read\n` +
      `- Key decisions made and their rationale\n` +
      `- What work remains to be done\n` +
      `- Any errors encountered and how they were resolved\n\n` +
      `## Conversation:\n${boundedTranscript(messages, MAX_SUMMARY_INPUT_CHARS)}\n\n## Summary:`;

    const { model, abortSignal } = config;
    const reasoningEffort = typeof model !== 'string' && model.provider === 'openai.responses'
      ? buildThinkingProviderOptions(model.modelId, 'low')?.openai?.reasoningEffort
      : undefined;
    const providerOptions = typeof reasoningEffort === 'string' ? { openai: { reasoningEffort } } : undefined;
    const result = await generateText({
      model, system: SUMMARIZER_SYSTEM_PROMPT, prompt, abortSignal, providerOptions, maxRetries: 0,
    });
    return {
      summary: result.text.trim() || boundedTranscript(messages, RAW_TRUNCATION_CHARS),
      usage: readTokenUsage(result.totalUsage ?? result.usage),
    };
  } catch {
    // Summarization failed — fall back to raw truncation
  }

  return { summary: boundedTranscript(messages, RAW_TRUNCATION_CHARS) };
}

/** Keep the task kickoff and the most recent work when the transcript is large. */
function boundedTranscript(messages: SessionMessage[], limit: number): string {
  const text = messages.map(msg => `[${msg.role.toUpperCase()}]\n${msg.content}`).join('\n\n---\n\n');
  if (text.length <= limit) return text;
  const kickoff = text.slice(0, Math.min(MAX_SUMMARY_KICKOFF_CHARS, Math.floor(limit / 3)));
  const omission = '\n\n[... conversation truncated ...]\n\n';
  const recent = text.slice(-(limit - kickoff.length - omission.length));
  return `${kickoff}${omission}${recent}`;
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * Build the continuation prompt injected as the initial user message.
 */
function buildContinuationPrompt(summary: string, continuationNumber: number): string {
  return (
    `## Session Continuation (${continuationNumber})\n\n` +
    `You are continuing a previous session that ran out of context window space. ` +
    `Here is a summary of your prior work:\n\n` +
    `${summary}\n\n` +
    `Continue where you left off. Do NOT repeat completed work. ` +
    `Focus on what remains to be done.`
  );
}

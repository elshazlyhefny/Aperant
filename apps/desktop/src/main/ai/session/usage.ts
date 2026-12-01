import type { TokenUsage } from './types';

/** AI SDK usage plus the field names used by the Claude Code engine. */
export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number };
  outputTokenDetails?: { reasoningTokens?: number };
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export function readTokenUsage(usage?: ModelUsage, fallback?: TokenUsage): TokenUsage {
  const promptTokens = usage?.inputTokens ?? usage?.promptTokens ?? fallback?.promptTokens ?? 0;
  const completionTokens = usage?.outputTokens ?? usage?.completionTokens ?? fallback?.completionTokens ?? 0;
  const cacheReadTokens = usage?.inputTokenDetails?.cacheReadTokens ?? usage?.cacheReadTokens ?? fallback?.cacheReadTokens;
  const cacheCreationTokens = usage?.inputTokenDetails?.cacheWriteTokens ?? usage?.cacheCreationTokens ?? fallback?.cacheCreationTokens;
  const thinkingTokens = usage?.outputTokenDetails?.reasoningTokens ?? fallback?.thinkingTokens;
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    ...(cacheReadTokens ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens ? { cacheCreationTokens } : {}),
    ...(thinkingTokens ? { thinkingTokens } : {}),
  };
}

export function addTokenUsage(target: TokenUsage, usage: TokenUsage): void {
  target.promptTokens += usage.promptTokens;
  target.completionTokens += usage.completionTokens;
  target.totalTokens += usage.totalTokens;
  if (usage.cacheReadTokens) target.cacheReadTokens = (target.cacheReadTokens ?? 0) + usage.cacheReadTokens;
  if (usage.cacheCreationTokens) target.cacheCreationTokens = (target.cacheCreationTokens ?? 0) + usage.cacheCreationTokens;
  if (usage.thinkingTokens) target.thinkingTokens = (target.thinkingTokens ?? 0) + usage.thinkingTokens;
}

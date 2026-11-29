// zeenha fork: classify the detected provider for desktop and headless without starting memory.
import type {
  MemoryHostedService,
  MemoryRetrievalDiagnostics,
  MemoryRetrievalReason,
} from '../../../shared/types/project';

export type {
  MemoryFallbackReason,
  MemoryHostedService,
  MemoryRetrievalDiagnostics,
  MemoryRetrievalMode,
  MemoryRetrievalReason,
} from '../../../shared/types/project';

export function retrievalModeForProvider(provider: string): {
  mode: 'keyword' | 'local_embeddings' | 'hosted_embeddings';
  hostedService?: MemoryHostedService;
} {
  switch (provider) {
    case 'openai':
    case 'google':
    case 'azure':
    case 'voyage':
      return { mode: 'hosted_embeddings', hostedService: provider };
    default:
      return { mode: provider.startsWith('ollama-') ? 'local_embeddings' : 'keyword' };
  }
}

// Only publish fixed EmbeddingProvider IDs, not arbitrary strings such as model names or URLs.
const NON_HOSTED_PROVIDER_IDS = new Set(['none', 'ollama-8b', 'ollama-4b', 'ollama-0.6b', 'ollama-generic']);

export function buildRetrievalDiagnostics(
  provider: string,
  reason?: MemoryRetrievalReason,
): MemoryRetrievalDiagnostics {
  const diagnostics: MemoryRetrievalDiagnostics = retrievalModeForProvider(provider);
  if (diagnostics.hostedService || NON_HOSTED_PROVIDER_IDS.has(provider)) {
    diagnostics.provider = provider;
  }
  if (reason !== undefined) diagnostics.reason = reason;
  return diagnostics;
}

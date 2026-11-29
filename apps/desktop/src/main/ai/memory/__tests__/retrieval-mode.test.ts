import { describe, expect, it } from 'vitest';
import {
  isLegacyMemoryEmbeddingProvider,
  SELECTABLE_MEMORY_EMBEDDING_PROVIDERS,
} from '../../../../shared/types/project';
import type { EmbeddingProvider } from '../embedding-service';
import { buildRetrievalDiagnostics, retrievalModeForProvider } from '../retrieval-mode';

const expectedModes = {
  openai: { mode: 'hosted_embeddings', hostedService: 'openai' },
  google: { mode: 'hosted_embeddings', hostedService: 'google' },
  azure: { mode: 'hosted_embeddings', hostedService: 'azure' },
  voyage: { mode: 'hosted_embeddings', hostedService: 'voyage' },
  'ollama-8b': { mode: 'local_embeddings' },
  'ollama-4b': { mode: 'local_embeddings' },
  'ollama-0.6b': { mode: 'local_embeddings' },
  'ollama-generic': { mode: 'local_embeddings' },
  none: { mode: 'keyword' },
} satisfies Record<EmbeddingProvider, ReturnType<typeof retrievalModeForProvider>>;

describe('memory retrieval diagnostics', () => {
  it.each(Object.entries(expectedModes))('reports the effective mode for %s', (provider, expected) => {
    expect(retrievalModeForProvider(provider)).toStrictEqual(expected);
    expect(buildRetrievalDiagnostics(provider)).toStrictEqual({ ...expected, provider });
  });

  it.each(['onnx', ''])('defaults to keyword for unknown provider %j', (provider) => {
    expect(retrievalModeForProvider(provider)).toStrictEqual({ mode: 'keyword' });
  });

  it('includes the fallback reason when supplied', () => {
    expect(buildRetrievalDiagnostics('ollama-4b', 'legacy_openrouter')).toStrictEqual({
      mode: 'local_embeddings',
      provider: 'ollama-4b',
      reason: 'legacy_openrouter',
    });
  });

  it.each(['sk-test-SECRET', 'https://my-azure.openai.azure.com', 'http://ollama.internal:11434'])(
    'does not serialize non-provider values',
    (value) => {
      expect(JSON.stringify(buildRetrievalDiagnostics(value))).not.toContain(value);
      const local = buildRetrievalDiagnostics(`ollama-${value}`);
      expect(local).toStrictEqual({ mode: 'local_embeddings' });
      expect(JSON.stringify(local)).not.toContain(value);
    },
  );
});

describe('memory embedding provider settings', () => {
  it('recognizes only OpenRouter as legacy', () => {
    expect(isLegacyMemoryEmbeddingProvider('openrouter')).toBe(true);
    expect(isLegacyMemoryEmbeddingProvider(undefined)).toBe(false);
    expect(isLegacyMemoryEmbeddingProvider('OpenRouter')).toBe(false);
    for (const provider of SELECTABLE_MEMORY_EMBEDDING_PROVIDERS) {
      expect(isLegacyMemoryEmbeddingProvider(provider)).toBe(false);
    }
  });

  it('offers only supported embedding providers', () => {
    expect(SELECTABLE_MEMORY_EMBEDDING_PROVIDERS).toEqual([
      'ollama', 'openai', 'voyage', 'google', 'azure_openai',
    ]);
  });
});

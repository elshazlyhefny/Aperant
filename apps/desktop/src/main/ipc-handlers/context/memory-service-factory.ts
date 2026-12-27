/**
 * Memory Service Factory
 *
 * Singleton factory for MemoryServiceImpl backed by libSQL.
 * Lazily initialized on first call; subsequent calls return the same instance.
 */

import { getMemoryClient } from '../../ai/memory/db';
import type { EmbeddingConfig } from '../../ai/memory/embedding-service';
import { createMemoryService } from '../../ai/memory/create-memory-service';
import type { MemoryServiceImpl } from '../../ai/memory/memory-service';
import type { MemoryRetrievalDiagnostics } from '../../ai/memory/retrieval-mode';
import { readSettingsFile } from '../../settings-utils';
import { isSecretEnvelope } from '../../../shared/utils/secret-envelope';

let _instance: MemoryServiceImpl | null = null;
let _initPromise: Promise<MemoryServiceImpl> | null = null;
let _embeddingProvider: string | null = null;
let _retrieval: MemoryRetrievalDiagnostics | null = null;
let _detectedAt = 0;

/** zeenha fork: how often to look for an embedding provider again while there is none. */
const REDETECT_INTERVAL_MS = 60_000;

/**
 * zeenha fork: a key that could not be decrypted stays an `aperant-secret:v1:` envelope.
 * Treat it as missing so ciphertext is never sent to an embedding provider.
 */
function usableKey(value: string | undefined): string | undefined {
  return isSecretEnvelope(value) ? undefined : value;
}

export function buildEmbeddingConfig(): EmbeddingConfig | undefined {
  const settings = readSettingsFile();
  if (!settings?.memoryEmbeddingProvider) return undefined;
  // zeenha fork: pass legacy openrouter through for fallback; globalOpenRouterApiKey is LLM-only.
  return {
    provider: settings.memoryEmbeddingProvider,
    openaiApiKey: usableKey(settings.globalOpenAIApiKey),
    openaiEmbeddingModel: settings.memoryOpenaiEmbeddingModel,
    googleApiKey: usableKey(settings.globalGoogleApiKey),
    googleEmbeddingModel: settings.memoryGoogleEmbeddingModel,
    azureApiKey: usableKey(settings.memoryAzureApiKey),
    azureBaseUrl: settings.memoryAzureBaseUrl,
    azureDeployment: settings.memoryAzureEmbeddingDeployment,
    voyageApiKey: usableKey(settings.memoryVoyageApiKey),
    voyageModel: settings.memoryVoyageEmbeddingModel,
    ollamaBaseUrl: settings.ollamaBaseUrl,
    ollamaModel: settings.memoryOllamaEmbeddingModel,
  };
}

/**
 * Get or create the singleton MemoryServiceImpl.
 * Initialization is lazy and idempotent — safe to call from multiple places.
 *
 * zeenha fork: without an embedding provider, memories are stored with hash vectors that
 * semantic search cannot match. So that state is not kept for the whole session: a call at
 * least a minute after the last detection builds the service again. The provider of an
 * existing service never changes, so a vector is always stored under the model that made it.
 */
export async function getMemoryService(): Promise<MemoryServiceImpl> {
  const previous = _instance;
  if (previous) {
    if (_embeddingProvider !== 'none' || Date.now() - _detectedAt < REDETECT_INTERVAL_MS) return previous;
  } else if (_initPromise) {
    return _initPromise;
  }
  // Set before detection starts, so concurrent calls keep using the previous service.
  _detectedAt = Date.now();

  const initPromise: Promise<MemoryServiceImpl> = (async () => {
    const db = await getMemoryClient();
    return createMemoryService(db, buildEmbeddingConfig());
  })().then((created) => {
    // zeenha fork: a settings reset can supersede detection while it is in flight.
    if (_initPromise === initPromise) {
      _embeddingProvider = created.embeddingProvider;
      _retrieval = created.retrieval;
      _instance = created.service;
    }
    return created.service;
  }).catch((error: unknown) => {
    if (previous) return previous;
    if (_initPromise === initPromise) {
      // Only cache the safe code; the error message can contain a local path.
      _retrieval = { mode: 'not_detected', reason: 'init_failed' };
      _initPromise = null;
    }
    throw error;
  });
  _initPromise = initPromise;
  return initPromise;
}

/**
 * Get the detected embedding provider string (e.g. 'ollama-4b', 'openai', 'onnx').
 * Returns null if the service has not been initialized yet.
 */
export function getEmbeddingProvider(): string | null {
  return _embeddingProvider;
}

/** zeenha fork: read the detected mode without opening the database or probing embeddings. */
export function getMemoryRetrievalDiagnostics(): MemoryRetrievalDiagnostics | null {
  return _retrieval;
}

/**
 * zeenha fork: whether agents (task workers, PR review) read and write memory.
 * On unless the user switched it off in the memory settings: the store is a
 * local libSQL file, and embeddings only leave the machine when the user
 * configured a hosted embedding provider themselves.
 */
export function isAgentMemoryEnabled(): boolean {
  return readSettingsFile()?.memoryEnabled !== false;
}

/**
 * Reset the singleton (e.g. for tests or after closing the DB).
 */
export function resetMemoryService(): void {
  _instance = null;
  _initPromise = null;
  _embeddingProvider = null;
  _retrieval = null;
}

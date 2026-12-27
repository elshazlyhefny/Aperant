/**
 * EmbeddingService
 *
 * Five-tier provider auto-detection:
 *   1. qwen3-embedding:8b via Ollama (>32GB RAM)
 *   2. qwen3-embedding:4b via Ollama (recommended default)
 *   3. qwen3-embedding:0.6b via Ollama (low-memory)
 *   4. Any other Ollama embedding model (nomic-embed-text, all-minilm, bge-*, etc.)
 *   5. Degraded hash-based fallback (no semantic similarity — install Ollama model to improve)
 *
 * Uses contextual embeddings: file/module context prepended to every embed call.
 * Supports MRL (Matryoshka) dimensions: 1024-dim is stored and searched; 256-dim truncation is supported but not persisted.
 * Caches embeddings in the embedding_cache table with 7-day TTL.
 */

import { createHash } from 'crypto';
import type { Client } from '@libsql/client';
import { embed, embedMany } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createAzure } from '@ai-sdk/azure';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { Memory } from './types';
import type { MemoryEmbeddingProvider, MemoryFallbackReason } from '../../../shared/types/project';

// ============================================================
// TYPES
// ============================================================

export type EmbeddingProvider =
  | 'openai' | 'google' | 'azure' | 'voyage'
  | 'ollama-8b' | 'ollama-4b' | 'ollama-0.6b' | 'ollama-generic'
  | 'none';

export type EmbeddingFallbackReason = MemoryFallbackReason;

export interface EmbeddingConfig {
  provider?: MemoryEmbeddingProvider;
  openaiApiKey?: string;
  openaiEmbeddingModel?: string;
  googleApiKey?: string;
  googleEmbeddingModel?: string;
  azureApiKey?: string;
  azureBaseUrl?: string;
  azureDeployment?: string;
  voyageApiKey?: string;
  voyageModel?: string;
  ollamaBaseUrl?: string;
  ollamaModel?: string;
}

/** Contextual text prefix for AST chunks before embedding */
export interface ASTChunk {
  content: string;
  filePath: string;
  language: string;
  chunkType: 'function' | 'class' | 'module' | 'prose';
  startLine: number;
  endLine: number;
  name?: string;
  contextPrefix: string;
}

// ============================================================
// CONTEXTUAL TEXT BUILDERS (exported for use by other modules)
// ============================================================

/**
 * Build contextual text for an AST chunk before embedding.
 * Prepends file/chunk context to improve retrieval quality.
 */
export function buildContextualText(chunk: ASTChunk): string {
  const prefix = [
    `File: ${chunk.filePath}`,
    chunk.chunkType !== 'module' ? `${chunk.chunkType}: ${chunk.name ?? 'unknown'}` : null,
    `Lines: ${chunk.startLine}-${chunk.endLine}`,
  ]
    .filter(Boolean)
    .join(' | ');

  return `${prefix}\n\n${chunk.content}`;
}

/**
 * Build contextual text for a memory entry before embedding.
 * Prepends file/module/type context to improve retrieval quality.
 */
export function buildMemoryContextualText(memory: Memory): string {
  const parts = [
    memory.relatedFiles.length > 0 ? `Files: ${memory.relatedFiles.join(', ')}` : null,
    memory.relatedModules.length > 0 ? `Module: ${memory.relatedModules[0]}` : null,
    `Type: ${memory.type}`,
  ]
    .filter(Boolean)
    .join(' | ');

  return parts ? `${parts}\n\n${memory.content}` : memory.content;
}

// ============================================================
// SERIALIZATION HELPERS
// ============================================================

function serializeEmbedding(embedding: number[]): Buffer {
  const buf = Buffer.allocUnsafe(embedding.length * 4);
  for (let i = 0; i < embedding.length; i++) {
    buf.writeFloatLE(embedding[i], i * 4);
  }
  return buf;
}

function deserializeEmbedding(buf: ArrayBuffer | Buffer | Uint8Array): number[] {
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf as ArrayBuffer);
  const result: number[] = [];
  for (let i = 0; i < view.length; i += 4) {
    result.push(view.readFloatLE(i));
  }
  return result;
}

// ============================================================
// EMBEDDING CACHE
// ============================================================

class EmbeddingCache {
  private readonly db: Client;
  private readonly TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

  constructor(db: Client) {
    this.db = db;
  }

  private cacheKey(text: string, modelId: string, dims: number): string {
    return createHash('sha256').update(`${text}:${modelId}:${dims}`).digest('hex');
  }

  async get(text: string, modelId: string, dims: number): Promise<number[] | null> {
    try {
      const key = this.cacheKey(text, modelId, dims);
      const result = await this.db.execute({
        sql: 'SELECT embedding FROM embedding_cache WHERE key = ? AND expires_at > ?',
        args: [key, Date.now()],
      });
      if (result.rows.length === 0) return null;
      const rawEmbedding = result.rows[0].embedding;
      if (!rawEmbedding) return null;
      return deserializeEmbedding(rawEmbedding as ArrayBuffer);
    } catch {
      return null;
    }
  }

  /**
   * Batched lookup: returns an array aligned with `texts` (null for misses).
   * Uses one SELECT per 500 keys. Non-fatal: on error returns all nulls.
   */
  async getMany(texts: string[], modelId: string, dims: number): Promise<(number[] | null)[]> {
    const results: (number[] | null)[] = texts.map(() => null);
    if (texts.length === 0) return results;
    try {
      const keys = texts.map((t) => this.cacheKey(t, modelId, dims));
      const uniqueKeys = [...new Set(keys)];
      const byKey = new Map<string, number[]>();
      const now = Date.now();
      const CHUNK = 500;
      for (let i = 0; i < uniqueKeys.length; i += CHUNK) {
        const chunk = uniqueKeys.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => '?').join(',');
        const result = await this.db.execute({
          sql: `SELECT key, embedding FROM embedding_cache WHERE key IN (${placeholders}) AND expires_at > ?`,
          args: [...chunk, now],
        });
        for (const row of result.rows) {
          if (!row.embedding) continue;
          byKey.set(String(row.key), deserializeEmbedding(row.embedding as ArrayBuffer));
        }
      }
      return keys.map((k) => byKey.get(k) ?? null);
    } catch {
      return results;
    }
  }

  async set(text: string, modelId: string, dims: number, embedding: number[]): Promise<void> {
    try {
      const key = this.cacheKey(text, modelId, dims);
      const expiresAt = Date.now() + this.TTL_MS;
      await this.db.execute({
        sql: 'INSERT OR REPLACE INTO embedding_cache (key, embedding, model_id, dims, expires_at) VALUES (?, ?, ?, ?, ?)',
        args: [key, serializeEmbedding(embedding), modelId, dims, expiresAt],
      });
    } catch {
      // Cache write failure is non-fatal
    }
  }

  async purgeExpired(): Promise<void> {
    try {
      await this.db.execute({
        sql: 'DELETE FROM embedding_cache WHERE expires_at <= ?',
        args: [Date.now()],
      });
    } catch {
      // Non-fatal
    }
  }
}

// ============================================================
// OLLAMA PROVIDER
// ============================================================

const OLLAMA_BASE_URL = 'http://localhost:11434';

interface OllamaTagsResponse {
  models: Array<{ name: string }>;
}

// zeenha fork: Ollama can answer 500 for a moment while it is running. One such answer
// used to disable semantic memory for the whole app session.
const OLLAMA_PROBE_ATTEMPTS = 3;
const OLLAMA_PROBE_RETRY_MS = 500;

async function checkOllamaAvailable(baseUrl = OLLAMA_BASE_URL): Promise<OllamaTagsResponse | null> {
  try {
    // CodeQL: file data in outbound request - validate baseUrl is a string pointing to localhost
    const safeBaseUrl = typeof baseUrl === 'string' && baseUrl.length > 0 ? baseUrl : OLLAMA_BASE_URL;
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(`${safeBaseUrl}/api/tags`, {
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) return (await response.json()) as OllamaTagsResponse;
      if (response.status < 500 || attempt >= OLLAMA_PROBE_ATTEMPTS) return null;
      await new Promise((resolve) => setTimeout(resolve, OLLAMA_PROBE_RETRY_MS));
    }
  } catch {
    return null;
  }
}

async function getSystemRamGb(): Promise<number> {
  try {
    // Node.js os.totalmem() returns bytes
    const { totalmem } = await import('os');
    return totalmem() / (1024 * 1024 * 1024);
  } catch {
    return 0;
  }
}

async function ollamaEmbed(model: string, text: string, baseUrl = OLLAMA_BASE_URL): Promise<number[]> {
  // CodeQL: file data in outbound request - validate model name and baseUrl from config are strings
  const safeBaseUrl = typeof baseUrl === 'string' && baseUrl.length > 0 ? baseUrl : OLLAMA_BASE_URL;
  const safeModel = typeof model === 'string' && model.length > 0 ? model : '';
  const response = await fetch(`${safeBaseUrl}/api/embeddings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: safeModel, prompt: text }),
  });
  if (!response.ok) {
    throw new Error(`Ollama embed failed: ${response.status} ${response.statusText}`);
  }
  const data = (await response.json()) as { embedding: number[] };
  return data.embedding;
}

/** Chunk size for the per-text fallback used against Ollama older than 0.3 */
const OLLAMA_LEGACY_CHUNK_SIZE = 4;

async function ollamaEmbedBatch(model: string, texts: string[], baseUrl = OLLAMA_BASE_URL): Promise<number[][]> {
  // Ollama 0.3+ exposes /api/embed, which takes an `input` array and returns
  // one (L2-normalised) vector per entry in a single request.
  // CodeQL: file data in outbound request - validate model name and baseUrl from config are strings
  const safeBaseUrl = typeof baseUrl === 'string' && baseUrl.length > 0 ? baseUrl : OLLAMA_BASE_URL;
  const safeModel = typeof model === 'string' && model.length > 0 ? model : '';
  const response = await fetch(`${safeBaseUrl}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: safeModel, input: texts }),
  });

  if (response.status === 404) {
    // Pre-0.3 Ollama has no /api/embed: fall back to per-text calls, a few at a time
    const results: number[][] = [];
    for (let i = 0; i < texts.length; i += OLLAMA_LEGACY_CHUNK_SIZE) {
      const chunk = texts.slice(i, i + OLLAMA_LEGACY_CHUNK_SIZE);
      const embeddings = await Promise.all(chunk.map((text) => ollamaEmbed(safeModel, text, safeBaseUrl)));
      results.push(...embeddings);
    }
    return results;
  }

  if (!response.ok) {
    throw new Error(`Ollama batch embed failed: ${response.status} ${response.statusText}`);
  }
  const data = (await response.json()) as { embeddings?: number[][] };
  if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
    throw new Error(
      `Ollama batch embed returned ${Array.isArray(data.embeddings) ? data.embeddings.length : 'no'} embeddings for ${texts.length} inputs`,
    );
  }
  return data.embeddings;
}

// ============================================================
// MRL TRUNCATION
// ============================================================

// zeenha fork: keep this in sync with the computeEmbed() and computeEmbedBatch()
// branches that use truncateToDim for 256-dim requests.
const LOCAL_TRUNCATION_PROVIDERS: ReadonlySet<EmbeddingProvider> = new Set([
  'voyage',
  'ollama-8b',
  'ollama-4b',
  'ollama-0.6b',
  'ollama-generic',
]);

/**
 * Truncate an embedding to a target dimension.
 * For Qwen3 MRL models, the first N dimensions preserve most of the information.
 */
function truncateToDim(embedding: number[], targetDim: number): number[] {
  if (embedding.length <= targetDim) return embedding;
  // L2-normalize the truncated slice per MRL spec
  const slice = embedding.slice(0, targetDim);
  const norm = Math.sqrt(slice.reduce((s, v) => s + v * v, 0));
  if (norm === 0) return slice;
  return slice.map((v) => v / norm);
}

// ============================================================
// EMBEDDING SERVICE
// ============================================================

export class EmbeddingService {
  private provider: EmbeddingProvider = 'none';
  private fallbackReason?: EmbeddingFallbackReason;
  private readonly cache: EmbeddingCache;
  private ollamaModel = 'qwen3-embedding:4b';
  private initialized = false;
  private readonly config: EmbeddingConfig | undefined;

  constructor(dbClient: Client, config?: EmbeddingConfig) {
    this.cache = new EmbeddingCache(dbClient);
    this.config = config;
  }

  /**
   * Auto-detect the best available embedding provider.
   * Priority: configured cloud provider > Ollama (RAM-based model selection) > hash fallback
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    // zeenha fork: OpenRouter is a legacy selection, never a hosted embedder.
    if (this.config?.provider === 'openrouter') {
      this.fallbackReason = 'legacy_openrouter';
    } else if (this.config?.provider) {
      // If a cloud provider has its required configuration, use it directly.
      const p = this.config.provider;
      if (p === 'openai' && this.config.openaiApiKey) {
        this.provider = 'openai';
        return;
      }
      if (p === 'google' && this.config.googleApiKey) {
        this.provider = 'google';
        return;
      }
      if (p === 'azure_openai' && this.config.azureApiKey && this.config.azureDeployment) {
        this.provider = 'azure';
        return;
      }
      if (p === 'voyage' && this.config.voyageApiKey) {
        this.provider = 'voyage';
        return;
      }
      if (p === 'openai' || p === 'google' || p === 'azure_openai' || p === 'voyage') {
        this.fallbackReason = 'hosted_key_missing';
      }
    }

    // Ollama auto-detection
    const ollamaBaseUrl = this.config?.ollamaBaseUrl ?? OLLAMA_BASE_URL;
    const ollamaTags = await checkOllamaAvailable(ollamaBaseUrl);
    if (ollamaTags) {
      const modelNames = ollamaTags.models.map((m) => m.name);

      // If a specific Ollama model is configured, use it directly
      if (this.config?.ollamaModel) {
        const configuredModel = this.config.ollamaModel;
        if (modelNames.some((n) => n === configuredModel || n.startsWith(`${configuredModel}:`))) {
          this.provider = 'ollama-generic';
          this.ollamaModel = configuredModel;
          return;
        }
        // zeenha fork: report the missing model even if another local model works.
        this.fallbackReason ??= 'configured_ollama_model_missing';
      }

      const ramGb = await getSystemRamGb();

      if (ramGb > 32 && modelNames.some((n) => n.startsWith('qwen3-embedding:8b'))) {
        this.provider = 'ollama-8b';
        this.ollamaModel = 'qwen3-embedding:8b';
        return;
      }

      if (modelNames.some((n) => n.startsWith('qwen3-embedding:4b'))) {
        this.provider = 'ollama-4b';
        this.ollamaModel = 'qwen3-embedding:4b';
        return;
      }

      if (modelNames.some((n) => n.startsWith('qwen3-embedding:0.6b'))) {
        this.provider = 'ollama-0.6b';
        this.ollamaModel = 'qwen3-embedding:0.6b';
        return;
      }

      // Check for any other embedding model on Ollama
      const embeddingModels = modelNames.filter(
        (n) => n.includes('embed') || n.includes('minilm') || n.includes('bge'),
      );
      if (embeddingModels.length > 0) {
        this.provider = 'ollama-generic';
        this.ollamaModel = embeddingModels[0];
        return;
      }
    }

    // Final fallback: degraded hash-based embeddings (no semantic similarity)
    this.provider = 'none';
    // zeenha fork: preserve configuration reasons over Ollama detection failures.
    this.fallbackReason ??= ollamaTags ? 'no_ollama_embedding_model' : 'ollama_unreachable';
  }

  getProvider(): EmbeddingProvider {
    return this.provider;
  }

  getFallbackReason(): EmbeddingFallbackReason | undefined {
    return this.fallbackReason;
  }

  /**
   * zeenha fork: derive a reduced-dim query vector from an already-computed full vector,
   * only for providers whose computeEmbed() itself derives that size by local MRL truncation.
   * Returns null when the provider requests reduced dims natively (openai/azure/google),
   * for the degraded 'none' provider, or when the input is unusable; callers must then use embed().
   */
  deriveQueryEmbedding(fullEmbedding: number[] | undefined, targetDims: 256): number[] | null {
    if (
      !LOCAL_TRUNCATION_PROVIDERS.has(this.provider) ||
      !Array.isArray(fullEmbedding) ||
      fullEmbedding.length < targetDims
    ) {
      return null;
    }
    return truncateToDim(fullEmbedding, targetDims);
  }

  /**
   * Embed a single text string.
   * Checks cache first; writes to cache on miss.
   *
   * @param text - The text to embed (should already be contextually formatted)
   * @param dims - Target dimension. 1024 (default) is what is stored and searched.
   *   256 is a truncated MRL variant that is supported but not persisted.
   */
  async embed(text: string, dims: 256 | 1024 = 1024): Promise<number[]> {
    const modelId = this.getModelId(dims);

    // Check cache
    const cached = await this.cache.get(text, modelId, dims);
    if (cached) return cached;

    const embedding = await this.computeEmbed(text, dims);

    await this.cache.set(text, modelId, dims, embedding);
    return embedding;
  }

  /**
   * Embed multiple texts in batch (for promotion-time bulk embeds).
   *
   * @param texts - Array of texts to embed
   * @param dims - Target dimension (default: 1024)
   */
  async embedBatch(texts: string[], dims: 256 | 1024 = 1024): Promise<number[][]> {
    if (texts.length === 0) return [];

    const modelId = this.getModelId(dims);

    // Check cache for all texts
    const results: (number[] | null)[] = await this.cache.getMany(texts, modelId, dims);

    // Identify cache misses
    const missIndices: number[] = [];
    const missTexts: string[] = [];
    for (let i = 0; i < texts.length; i++) {
      if (results[i] === null) {
        missIndices.push(i);
        missTexts.push(texts[i]);
      }
    }

    if (missTexts.length > 0) {
      const freshEmbeddings = await this.computeEmbedBatch(missTexts, dims);

      // Store in cache and fill results
      await Promise.all(
        missTexts.map((text, i) => this.cache.set(text, modelId, dims, freshEmbeddings[i])),
      );

      for (let i = 0; i < missIndices.length; i++) {
        results[missIndices[i]] = freshEmbeddings[i];
      }
    }

    return results as number[][];
  }

  /**
   * Embed a memory using contextual text (file/module/type context prepended).
   * Always uses 1024-dim for storage quality.
   */
  async embedMemory(memory: Memory): Promise<number[]> {
    const contextualText = buildMemoryContextualText(memory);
    return this.embed(contextualText, 1024);
  }

  /**
   * Embed an AST chunk using contextual text.
   * Always uses 1024-dim for storage quality.
   */
  async embedChunk(chunk: ASTChunk): Promise<number[]> {
    const contextualText = buildContextualText(chunk);
    return this.embed(contextualText, 1024);
  }

  // ============================================================
  // PRIVATE HELPERS
  // ============================================================

  private getModelId(dims: 256 | 1024): string {
    switch (this.provider) {
      case 'openai':
        return `openai:${this.config?.openaiEmbeddingModel ?? 'text-embedding-3-small'}-d${dims}`;
      case 'google':
        return `google:${this.config?.googleEmbeddingModel ?? 'gemini-embedding-001'}-d${dims}`;
      case 'azure':
        return `azure:${this.config?.azureDeployment}-d${dims}`;
      case 'voyage':
        return `voyage:${this.config?.voyageModel ?? 'voyage-3'}-d${dims}`;
      case 'ollama-8b':
        return `qwen3-embedding:8b-d${dims}`;
      case 'ollama-4b':
        return `qwen3-embedding:4b-d${dims}`;
      case 'ollama-0.6b':
        return `qwen3-embedding:0.6b-d${dims}`;
      case 'ollama-generic':
        return `${this.ollamaModel}-d${dims}`;
      case 'none':
        return 'none-degraded';
    }
  }

  private createEmbeddingModel() {
    switch (this.provider) {
      case 'openai': {
        const openai = createOpenAI({ apiKey: this.config!.openaiApiKey });
        return openai.embedding(this.config?.openaiEmbeddingModel ?? 'text-embedding-3-small');
      }
      case 'google': {
        const google = createGoogleGenerativeAI({ apiKey: this.config!.googleApiKey });
        return google.embedding(this.config?.googleEmbeddingModel ?? 'gemini-embedding-001');
      }
      case 'azure': {
        const azure = createAzure({ apiKey: this.config!.azureApiKey, baseURL: this.config!.azureBaseUrl });
        return azure.embedding(this.config!.azureDeployment!);
      }
      case 'voyage': {
        const voyage = createOpenAICompatible({
          name: 'voyage',
          apiKey: this.config!.voyageApiKey,
          baseURL: 'https://api.voyageai.com/v1',
        });
        return voyage.textEmbeddingModel(this.config?.voyageModel ?? 'voyage-3');
      }
      default:
        return undefined;
    }
  }

  private async computeEmbed(text: string, dims: 256 | 1024): Promise<number[]> {
    switch (this.provider) {
      case 'openai':
      case 'azure': {
        const model = this.createEmbeddingModel();
        const { embedding } = await embed({
          model: model!,
          value: text,
          providerOptions: { openai: { dimensions: dims } },
        });
        return embedding;
      }
      case 'google': {
        const model = this.createEmbeddingModel();
        const { embedding } = await embed({
          model: model!,
          value: text,
          providerOptions: { google: { outputDimensionality: dims } },
        });
        return embedding;
      }
      case 'voyage': {
        const model = this.createEmbeddingModel();
        const { embedding } = await embed({ model: model!, value: text });
        return dims === 256 ? truncateToDim(embedding, 256) : embedding;
      }

      case 'ollama-8b':
      case 'ollama-4b':
      case 'ollama-0.6b':
      case 'ollama-generic': {
        const ollamaBaseUrl = this.config?.ollamaBaseUrl ?? OLLAMA_BASE_URL;
        const raw = await ollamaEmbed(this.ollamaModel, text, ollamaBaseUrl);
        return dims === 256 ? truncateToDim(raw, 256) : raw;
      }

      case 'none': {
        return this.degradedEmbed(text, dims);
      }
    }
  }

  private async computeEmbedBatch(texts: string[], dims: 256 | 1024): Promise<number[][]> {
    switch (this.provider) {
      case 'openai':
      case 'azure': {
        const model = this.createEmbeddingModel();
        const { embeddings } = await embedMany({
          model: model!,
          values: texts,
          providerOptions: { openai: { dimensions: dims } },
        });
        return embeddings;
      }
      case 'google': {
        const model = this.createEmbeddingModel();
        const { embeddings } = await embedMany({
          model: model!,
          values: texts,
          providerOptions: { google: { outputDimensionality: dims } },
        });
        return embeddings;
      }
      case 'voyage': {
        const model = this.createEmbeddingModel();
        const { embeddings } = await embedMany({ model: model!, values: texts });
        return dims === 256 ? embeddings.map((e) => truncateToDim(e, 256)) : embeddings;
      }

      case 'ollama-8b':
      case 'ollama-4b':
      case 'ollama-0.6b':
      case 'ollama-generic': {
        const ollamaBaseUrl = this.config?.ollamaBaseUrl ?? OLLAMA_BASE_URL;
        const raws = await ollamaEmbedBatch(this.ollamaModel, texts, ollamaBaseUrl);
        return dims === 256 ? raws.map((r) => truncateToDim(r, 256)) : raws;
      }

      case 'none': {
        return Promise.all(texts.map((t) => this.degradedEmbed(t, dims)));
      }
    }
  }

  private degradedEmbedWarned = false;

  /**
   * Degraded fallback that returns deterministic hash-based pseudo-embeddings.
   * NOT suitable for semantic search — similar texts will NOT have similar embeddings.
   * Users should install an Ollama embedding model or set OPENAI_API_KEY for real search.
   */
  private degradedEmbed(text: string, dims: 256 | 1024 = 1024): number[] {
    if (!this.degradedEmbedWarned) {
      console.warn(
        '[EmbeddingService] No embedding provider available. ' +
          'Install Ollama with an embedding model (e.g., `ollama pull nomic-embed-text`) ' +
          'for semantic search. Using hash-based fallback (no semantic similarity).',
      );
      this.degradedEmbedWarned = true;
    }
    // Deterministic fallback: hash text to produce consistent pseudo-embedding
    // NOT suitable for semantic search — similar texts won't have similar embeddings
    const hash = createHash('sha256').update(text).digest();
    const embedding: number[] = [];
    for (let i = 0; i < dims; i++) {
      embedding.push((hash[i % hash.length] / 255) * 2 - 1);
    }
    const norm = Math.sqrt(embedding.reduce((s, v) => s + v * v, 0));
    return norm > 0 ? embedding.map((v) => v / norm) : embedding;
  }
}

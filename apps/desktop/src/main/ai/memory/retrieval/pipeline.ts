/**
 * Retrieval Pipeline Orchestrator
 *
 * Main entry point. Ties together all retrieval stages:
 *   1. Parallel candidate generation (BM25 + Dense + Graph)
 *   2. Weighted RRF fusion
 *   2b. Graph neighborhood boost
 *   3. Reranking (top 20 → top 8): Cohere cross-encoder API, or for the
 *      Ollama provider cosine similarity over stored embeddings (no HTTP)
 *   4. Phase-aware context packing
 */

import type { Client } from '@libsql/client';
import type { Memory, UniversalPhase } from '../types';
import type { EmbeddingService } from '../embedding-service';
import { detectQueryType, QUERY_TYPE_WEIGHTS } from './query-classifier';
import { searchBM25 } from './bm25-search';
import { searchDenseWithQueryEmbedding } from './dense-search';
import { searchGraph } from './graph-search';
import { weightedRRF } from './rrf-fusion';
import { applyGraphNeighborhoodBoost } from './graph-boost';
import { Reranker } from './reranker';
import { packContext } from './context-packer';

// ============================================================
// TYPES
// ============================================================

export interface RetrievalConfig {
  phase: UniversalPhase;
  projectId: string;
  recentFiles?: string[];
  recentToolCalls?: string[];
  maxResults?: number;
}

export interface RetrievalResult {
  memories: Memory[];
  formattedContext: string;
}

// Float32 little-endian BLOB -> number[] (same format as dense-search.ts)
function deserializeEmbedding(buf: ArrayBuffer | Buffer | Uint8Array): number[] {
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf as ArrayBuffer);
  const result: number[] = [];
  for (let i = 0; i + 4 <= view.length; i += 4) {
    result.push(view.readFloatLE(i));
  }
  return result;
}

// ============================================================
// PIPELINE CLASS
// ============================================================

export class RetrievalPipeline {
  /** Caches only positive "rows exist" results for dense search, keyed by `${projectId}:${dims}`. */
  private readonly denseRowsCache = new Map<string, boolean>();

  constructor(
    private readonly db: Client,
    private readonly embeddingService: EmbeddingService,
    private readonly reranker: Reranker,
  ) {}

  /**
   * Run the complete retrieval pipeline for a query.
   *
   * @param query - Search query text
   * @param config - Phase, project, and context configuration
   */
  async search(query: string, config: RetrievalConfig): Promise<RetrievalResult> {
    const queryType = detectQueryType(query, config.recentToolCalls);
    const weights = QUERY_TYPE_WEIGHTS[queryType];

    // Stage 1: Parallel candidate generation from all three paths
    const [
      bm25Results,
      { results: denseResults, queryEmbedding: denseQueryEmbedding },
      graphResults,
    ] = await Promise.all([
      searchBM25(this.db, query, config.projectId, 20),
      // zeenha fork: 1024 matches the only stored dims (MemoryService.store writes 1024-dim rows).
      searchDenseWithQueryEmbedding(
        this.db, query, this.embeddingService, config.projectId, 1024, 30, this.denseRowsCache,
      ),
      searchGraph(this.db, config.recentFiles ?? [], config.projectId, 15),
    ]);

    // Stage 2a: Weighted RRF fusion (application-side — no SQL FULL OUTER JOIN)
    const fused = weightedRRF([
      {
        results: bm25Results.map((r) => ({ memoryId: r.memoryId })),
        weight: weights.fts,
        name: 'bm25',
      },
      {
        results: denseResults.map((r) => ({ memoryId: r.memoryId })),
        weight: weights.dense,
        name: 'dense',
      },
      {
        results: graphResults.map((r) => ({ memoryId: r.memoryId })),
        weight: weights.graph,
        name: 'graph',
      },
    ]);

    // Stage 2b: Graph neighborhood boost
    const boosted = await applyGraphNeighborhoodBoost(
      this.db,
      fused,
      config.projectId,
    );

    // Fetch full memory records for top candidates
    const topCandidateIds = boosted.slice(0, 20).map((r) => r.memoryId);
    const memories = await this.fetchMemories(topCandidateIds);

    if (memories.length === 0) {
      return { memories: [], formattedContext: '' };
    }

    // Stage 3: Reranking (top 20 → top maxResults).
    // Cohere path: cross-encoder API. Ollama path: cosine similarity between
    // the query embedding and stored memory embeddings. Skip prep when rerank() passes through.
    const maxResults = config.maxResults ?? 8;
    let queryEmbedding: number[] | undefined;
    let stored = new Map<string, number[]>();
    if (this.reranker.needsRerankInputs(memories.length, maxResults)) {
      // zeenha fork: reuse the dense vector when the 256-dim form is a local MRL prefix
      // (voyage/ollama); provider-native dims (openai/azure/google) and 'none' keep the dedicated request.
      queryEmbedding = this.embeddingService.deriveQueryEmbedding(denseQueryEmbedding, 256) ?? undefined;
      if (!queryEmbedding) {
        try {
          // The cache key includes dims, so this uses a separate entry and may call the provider.
          queryEmbedding = await this.embeddingService.embed(query, 256);
        } catch {
          queryEmbedding = undefined;
        }
      }
      stored = await this.fetchStoredEmbeddings(memories.map((m) => m.id));
    }
    const reranked = await this.reranker.rerank(
      query,
      memories.map((m) => ({
        memoryId: m.id,
        content: `[${m.type}] ${m.relatedFiles.join(', ')}: ${m.content}`,
        embedding: stored.get(m.id),
      })),
      maxResults,
      { queryEmbedding },
    );

    // Re-order memories by reranker score
    const rerankedMemories = reranked
      .map((r) => memories.find((m) => m.id === r.memoryId))
      .filter((m): m is Memory => m !== undefined);

    // Stage 4: Phase-aware context packing
    const formattedContext = packContext(rerankedMemories, config.phase);

    return { memories: rerankedMemories, formattedContext };
  }

  // ============================================================
  // PRIVATE HELPERS
  // ============================================================

  private async fetchMemories(ids: string[]): Promise<Memory[]> {
    if (ids.length === 0) return [];

    const placeholders = ids.map(() => '?').join(',');

    try {
      const result = await this.db.execute({
        sql: `SELECT * FROM memories WHERE id IN (${placeholders}) AND deprecated = 0`,
        args: ids,
      });

      // Preserve the order from the ids array (RRF ranking order)
      const byId = new Map<string, Memory>();
      for (const row of result.rows) {
        const memory = this.rowToMemory(row as Record<string, unknown>);
        byId.set(memory.id, memory);
      }

      return ids.map((id) => byId.get(id)).filter((m): m is Memory => m !== undefined);
    } catch {
      return [];
    }
  }

  private async fetchStoredEmbeddings(ids: string[]): Promise<Map<string, number[]>> {
    const out = new Map<string, number[]>();
    if (ids.length === 0) return out;

    try {
      const placeholders = ids.map(() => '?').join(',');
      const result = await this.db.execute({
        sql: `SELECT memory_id, embedding FROM memory_embeddings WHERE memory_id IN (${placeholders})`,
        args: ids,
      });
      for (const row of result.rows) {
        if (!row.embedding) continue;
        out.set(row.memory_id as string, deserializeEmbedding(row.embedding as ArrayBuffer));
      }
      return out;
    } catch {
      return new Map();
    }
  }

  private rowToMemory(row: Record<string, unknown>): Memory {
    const parseJson = <T>(val: unknown, fallback: T): T => {
      if (typeof val === 'string') {
        try {
          return JSON.parse(val) as T;
        } catch {
          return fallback;
        }
      }
      return fallback;
    };

    return {
      id: row.id as string,
      type: row.type as Memory['type'],
      content: row.content as string,
      confidence: (row.confidence as number) ?? 0.8,
      tags: parseJson<string[]>(row.tags, []),
      relatedFiles: parseJson<string[]>(row.related_files, []),
      relatedModules: parseJson<string[]>(row.related_modules, []),
      createdAt: row.created_at as string,
      lastAccessedAt: row.last_accessed_at as string,
      accessCount: (row.access_count as number) ?? 0,
      scope: (row.scope as Memory['scope']) ?? 'global',
      source: (row.source as Memory['source']) ?? 'agent_explicit',
      sessionId: (row.session_id as string) ?? '',
      commitSha: (row.commit_sha as string | null) ?? undefined,
      provenanceSessionIds: parseJson<string[]>(row.provenance_session_ids, []),
      targetNodeId: (row.target_node_id as string | null) ?? undefined,
      impactedNodeIds: parseJson<string[]>(row.impacted_node_ids, []),
      relations: parseJson(row.relations, []),
      decayHalfLifeDays: (row.decay_half_life_days as number | null) ?? undefined,
      needsReview: Boolean(row.needs_review),
      userVerified: Boolean(row.user_verified),
      citationText: (row.citation_text as string | null) ?? undefined,
      pinned: Boolean(row.pinned),
      deprecated: Boolean(row.deprecated),
      deprecatedAt: (row.deprecated_at as string | null) ?? undefined,
      staleAt: (row.stale_at as string | null) ?? undefined,
      projectId: row.project_id as string,
      trustLevelScope: (row.trust_level_scope as string | null) ?? undefined,
      chunkType: (row.chunk_type as Memory['chunkType']) ?? undefined,
      chunkStartLine: (row.chunk_start_line as number | null) ?? undefined,
      chunkEndLine: (row.chunk_end_line as number | null) ?? undefined,
      contextPrefix: (row.context_prefix as string | null) ?? undefined,
      embeddingModelId: (row.embedding_model_id as string | null) ?? undefined,
      workUnitRef: row.work_unit_ref
        ? parseJson(row.work_unit_ref, undefined)
        : undefined,
      methodology: (row.methodology as string | null) ?? undefined,
    };
  }
}

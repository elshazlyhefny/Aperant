/**
 * pipeline.test.ts — Integration test of the full retrieval pipeline with stubbed providers
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Client } from '@libsql/client';
import { getInMemoryClient } from '../../db';
import { RetrievalPipeline } from '../../retrieval/pipeline';
import { Reranker } from '../../retrieval/reranker';
import { EmbeddingService } from '../../embedding-service';

// ============================================================
// HELPERS
// ============================================================

async function seedMemory(
  client: Client,
  id: string,
  content: string,
  projectId: string,
  type: string = 'gotcha',
): Promise<void> {
  const now = new Date().toISOString();

  await client.execute({
    sql: `INSERT INTO memories (
      id, type, content, confidence, tags, related_files, related_modules,
      created_at, last_accessed_at, access_count, scope, source, project_id, deprecated
    ) VALUES (?, ?, ?, 0.9, '[]', '[]', '[]', ?, ?, 0, 'global', 'agent_explicit', ?, 0)`,
    args: [id, type, content, now, now, projectId],
  });

  await client.execute({
    sql: `INSERT INTO memories_fts (memory_id, content, tags, related_files) VALUES (?, ?, '[]', '[]')`,
    args: [id, content],
  });
}

function statementSql(statement: string | { sql: string }): string {
  return (typeof statement === 'string' ? statement : statement.sql).replace(/\s+/g, ' ').trim();
}

function makeMockEmbeddingService(): EmbeddingService {
  return {
    embed: vi.fn().mockResolvedValue(new Array(1024).fill(0.1)),
    deriveQueryEmbedding: vi.fn().mockReturnValue(null),
    embedBatch: vi.fn().mockResolvedValue([]),
    embedMemory: vi.fn().mockResolvedValue(new Array(1024).fill(0.1)),
    embedChunk: vi.fn().mockResolvedValue(new Array(1024).fill(0.1)),
    initialize: vi.fn().mockResolvedValue(undefined),
    getProvider: vi.fn().mockReturnValue('none'),
  } as unknown as EmbeddingService;
}

// ============================================================
// TESTS
// ============================================================

let client: Client;

beforeEach(async () => {
  client = await getInMemoryClient();
});

afterEach(() => {
  client.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('RetrievalPipeline', () => {
  it('returns empty result for empty database', async () => {
    const embeddingService = makeMockEmbeddingService();
    const reranker = new Reranker('none');
    const pipeline = new RetrievalPipeline(client, embeddingService, reranker);

    const result = await pipeline.search('authentication', {
      phase: 'implement',
      projectId: 'test-project',
    });

    expect(result.memories).toEqual([]);
    expect(result.formattedContext).toBe('');
  });

  it('returns memories matching a query via BM25', async () => {
    await seedMemory(client, 'mem-001', 'JWT token expiry must be checked in middleware', 'proj-a');

    const embeddingService = makeMockEmbeddingService();
    const reranker = new Reranker('none');
    const pipeline = new RetrievalPipeline(client, embeddingService, reranker);

    const result = await pipeline.search('JWT token', {
      phase: 'implement',
      projectId: 'proj-a',
    });

    expect(result.memories.length).toBeGreaterThan(0);
    expect(result.memories[0].id).toBe('mem-001');
    expect(result.formattedContext).toContain('JWT token expiry');
  });

  it('scopes results to correct project', async () => {
    await seedMemory(client, 'proj-a-mem', 'gotcha for project a', 'proj-a');
    await seedMemory(client, 'proj-b-mem', 'gotcha for project b', 'proj-b');

    const embeddingService = makeMockEmbeddingService();
    const reranker = new Reranker('none');
    const pipeline = new RetrievalPipeline(client, embeddingService, reranker);

    const result = await pipeline.search('gotcha', {
      phase: 'implement',
      projectId: 'proj-a',
    });

    const ids = result.memories.map((m) => m.id);
    expect(ids).toContain('proj-a-mem');
    expect(ids).not.toContain('proj-b-mem');
  });

  it('includes formatted context with phase-appropriate structure', async () => {
    await seedMemory(client, 'mem-001', 'critical gotcha about Electron path resolution', 'proj-a', 'gotcha');

    const embeddingService = makeMockEmbeddingService();
    const reranker = new Reranker('none');
    const pipeline = new RetrievalPipeline(client, embeddingService, reranker);

    const result = await pipeline.search('electron path', {
      phase: 'implement',
      projectId: 'proj-a',
    });

    if (result.memories.length > 0) {
      expect(result.formattedContext).toContain('Relevant Context from Memory');
      expect(result.formattedContext).toContain('Gotcha');
    }
  });

  it('respects maxResults config', async () => {
    // Seed 5 memories
    for (let i = 0; i < 5; i++) {
      await seedMemory(client, `mem-${i}`, `authentication gotcha number ${i}`, 'proj-a');
    }

    const embeddingService = makeMockEmbeddingService();
    const reranker = new Reranker('none');
    const pipeline = new RetrievalPipeline(client, embeddingService, reranker);

    const result = await pipeline.search('authentication', {
      phase: 'implement',
      projectId: 'proj-a',
      maxResults: 2,
    });

    expect(result.memories.length).toBeLessThanOrEqual(2);
  });

  it('handles graph search gracefully when no recentFiles provided', async () => {
    await seedMemory(client, 'mem-001', 'some memory content', 'proj-a');

    const embeddingService = makeMockEmbeddingService();
    const reranker = new Reranker('none');
    const pipeline = new RetrievalPipeline(client, embeddingService, reranker);

    // No recentFiles — graph search should return empty gracefully
    await expect(
      pipeline.search('content', {
        phase: 'explore',
        projectId: 'proj-a',
        // recentFiles: undefined
      }),
    ).resolves.not.toThrow();
  });

  it('calls embedding service at 1024 dims for dense search when embeddings are stored', async () => {
    await seedMemory(client, 'mem-emb', 'architecture notes', 'proj-a');
    const buf = Buffer.alloc(1024 * 4);
    await client.execute({
      sql: `INSERT INTO memory_embeddings (memory_id, embedding, model_id, dims, created_at)
        VALUES (?, ?, 'test', 1024, ?)`,
      args: ['mem-emb', buf, new Date().toISOString()],
    });

    const embeddingService = makeMockEmbeddingService();
    const reranker = new Reranker('none');
    const pipeline = new RetrievalPipeline(client, embeddingService, reranker);

    await pipeline.search('semantic query about architecture', {
      phase: 'explore',
      projectId: 'proj-a',
    });

    expect(embeddingService.embed).toHaveBeenCalledWith('semantic query about architecture', 1024);
  });

  it('skips query embedding when no embeddings are stored', async () => {
    await seedMemory(client, 'mem-noemb', 'architecture notes', 'proj-a');
    const embeddingService = makeMockEmbeddingService();
    const reranker = new Reranker('none');
    const pipeline = new RetrievalPipeline(client, embeddingService, reranker);

    await pipeline.search('semantic query about architecture', {
      phase: 'explore',
      projectId: 'proj-a',
    });

    expect(embeddingService.embed).not.toHaveBeenCalled();
  });

  it('does not embed the query on an empty database', async () => {
    const embeddingService = makeMockEmbeddingService();
    const pipeline = new RetrievalPipeline(client, embeddingService, new Reranker('none'));

    await pipeline.search('anything at all', { phase: 'explore', projectId: 'proj-a' });

    expect(embeddingService.embed).not.toHaveBeenCalled();
  });

  it('returns a memory via the dense path when BM25 has no keyword overlap', async () => {
    await seedMemory(client, 'mem-dense', 'zebra giraffe habitat notes', 'proj-a');
    const vec = new Array(1024).fill(0.1);
    await client.execute({
      sql: `INSERT INTO memory_embeddings (memory_id, embedding, model_id, dims, created_at)
        VALUES (?, ?, 'test', 1024, ?)`,
      args: ['mem-dense', Buffer.from(new Float32Array(vec).buffer), new Date().toISOString()],
    });

    const embeddingService = makeMockEmbeddingService();
    const pipeline = new RetrievalPipeline(client, embeddingService, new Reranker('none'));

    const result = await pipeline.search('quantum spreadsheet', {
      phase: 'explore',
      projectId: 'proj-a',
    });

    expect(result.memories.map((m) => m.id)).toContain('mem-dense');
  });

  describe('ollama cosine reranking', () => {
    async function seedEmbedding(id: string, hotIndex: number): Promise<void> {
      const buf = Buffer.alloc(1024 * 4);
      buf.writeFloatLE(1, hotIndex * 4);
      await client.execute({
        sql: `INSERT INTO memory_embeddings (memory_id, embedding, model_id, dims, created_at)
          VALUES (?, ?, 'test', 1024, ?)`,
        args: [id, buf, new Date().toISOString()],
      });
    }

    function queryVector(): number[] {
      const v = new Array(256).fill(0);
      v[0] = 1;
      return v;
    }

    it('ranks by stored-embedding cosine similarity with no HTTP calls', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      for (let i = 0; i < 10; i++) {
        await seedMemory(client, `mem-${i}`, `authentication gotcha number ${i}`, 'proj-a');
        // mem-9 is aligned with the query; the rest point elsewhere
        await seedEmbedding(`mem-${i}`, i === 9 ? 0 : i + 1);
      }

      const embeddingService = makeMockEmbeddingService();
      (embeddingService.embed as ReturnType<typeof vi.fn>).mockResolvedValue(queryVector());
      const pipeline = new RetrievalPipeline(client, embeddingService, new Reranker('ollama'));

      const result = await pipeline.search('authentication', {
        phase: 'implement',
        projectId: 'proj-a',
        maxResults: 3,
      });

      expect(result.memories).toHaveLength(3);
      expect(result.memories[0].id).toBe('mem-9');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('falls back to RRF order when memory_embeddings is empty', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      for (let i = 0; i < 10; i++) {
        await seedMemory(client, `mem-${i}`, `authentication gotcha number ${i}`, 'proj-a');
      }

      const embeddingService = makeMockEmbeddingService();
      (embeddingService.embed as ReturnType<typeof vi.fn>).mockResolvedValue(queryVector());

      const baseline = await new RetrievalPipeline(
        client,
        embeddingService,
        new Reranker('none'),
      ).search('authentication', { phase: 'implement', projectId: 'proj-a', maxResults: 3 });

      const result = await new RetrievalPipeline(
        client,
        embeddingService,
        new Reranker('ollama'),
      ).search('authentication', { phase: 'implement', projectId: 'proj-a', maxResults: 3 });

      expect(result.memories).toHaveLength(3);
      expect(result.memories.map((m) => m.id)).toEqual(baseline.memories.map((m) => m.id));
      expect(fetchMock).not.toHaveBeenCalled();
    });

    describe('local rerank preparation', () => {
      const query = 'authentication';
      const config = { phase: 'implement', projectId: 'proj-a', maxResults: 3 } as const;
      const candidateCount = 10;

      async function seedCandidates(withEmbeddings = true): Promise<void> {
        for (let i = 0; i < candidateCount; i++) {
          const id = `mem-${i}`;
          await seedMemory(client, id, `${query} gotcha number ${i}`, config.projectId);
          if (withEmbeddings) {
            // mem-0 aligns in the dense-only tail; mem-9 aligns in the rerank prefix.
            const hotIndex = i === 0 ? 512 : i === candidateCount - 1 ? 0 : i + 1;
            await seedEmbedding(id, hotIndex);
          }
        }
      }

      function fullQueryVector(): number[] {
        const vector = [...queryVector(), ...new Array<number>(1024 - 256).fill(0)];
        vector[512] = 10;
        return vector;
      }

      beforeEach(() => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected HTTP request')));
      });

      it('reuses the dense query vector for cosine reranking', async () => {
        await seedCandidates();
        const embeddingService = makeMockEmbeddingService();
        const fullVector = fullQueryVector();
        vi.mocked(embeddingService.getProvider).mockReturnValue('ollama-4b');
        vi.mocked(embeddingService.embed).mockResolvedValueOnce(fullVector);
        vi.mocked(embeddingService.deriveQueryEmbedding).mockReturnValue(queryVector());
        const pipeline = new RetrievalPipeline(client, embeddingService, new Reranker('ollama'));

        const result = await pipeline.search(query, config);

        expect(embeddingService.embed).toHaveBeenCalledExactlyOnceWith(query, 1024);
        expect(embeddingService.deriveQueryEmbedding).toHaveBeenCalledExactlyOnceWith(fullVector, 256);
        expect(result.memories).toHaveLength(config.maxResults);
        expect(result.memories[0].id).toBe('mem-9');
        expect(fetch).not.toHaveBeenCalled();
      });

      it('requests the provider-native 256-dim vector when derivation returns null', async () => {
        await seedCandidates();
        const embeddingService = makeMockEmbeddingService();
        const fullVector = fullQueryVector();
        vi.mocked(embeddingService.getProvider).mockReturnValue('openai');
        const embed = vi.mocked(embeddingService.embed)
          .mockResolvedValueOnce(fullVector)
          .mockResolvedValueOnce(queryVector());
        const pipeline = new RetrievalPipeline(client, embeddingService, new Reranker('ollama'));

        const result = await pipeline.search(query, config);

        expect(embeddingService.deriveQueryEmbedding).toHaveBeenCalledExactlyOnceWith(fullVector, 256);
        expect(embed.mock.calls).toEqual([[query, 1024], [query, 256]]);
        expect(result.memories[0].id).toBe('mem-9');
      });

      it.each(['resolves', 'rejects'])('keeps RRF order without a dense vector when the fallback %s', async (outcome) => {
        await seedCandidates(false);
        const embeddingService = makeMockEmbeddingService();
        const embed = vi.mocked(embeddingService.embed);
        if (outcome === 'rejects') {
          embed.mockRejectedValueOnce(new Error('Query embedding unavailable'));
        } else {
          embed.mockResolvedValueOnce(queryVector());
        }
        const baseline = await new RetrievalPipeline(
          client, makeMockEmbeddingService(), new Reranker('none'),
        ).search(query, config);
        const pipeline = new RetrievalPipeline(client, embeddingService, new Reranker('ollama'));

        const result = await pipeline.search(query, config);

        expect(embeddingService.deriveQueryEmbedding).toHaveBeenCalledExactlyOnceWith(undefined, 256);
        expect(embed).toHaveBeenCalledExactlyOnceWith(query, 256);
        expect(result.memories).toHaveLength(config.maxResults);
        expect(result.memories.map((m) => m.id)).toEqual(baseline.memories.map((m) => m.id));
      });

      it.each([
        { provider: 'ollama', maxResults: candidateCount + 1 },
        { provider: 'ollama', maxResults: candidateCount },
        { provider: 'none', maxResults: config.maxResults },
        { provider: 'cohere', maxResults: config.maxResults },
      ] as const)('skips local prep with $provider and maxResults=$maxResults', async ({ provider, maxResults }) => {
        await seedCandidates();
        const baseline = await new RetrievalPipeline(
          client, makeMockEmbeddingService(), new Reranker('none'),
        ).search(query, { ...config, maxResults: candidateCount });
        expect(baseline.memories).toHaveLength(candidateCount);
        if (provider === 'cohere') {
          // Exercise the Cohere path without a real request.
          vi.stubEnv('COHERE_API_KEY', 'test');
        }
        const execute = vi.spyOn(client, 'execute');
        const embeddingService = makeMockEmbeddingService();
        const pipeline = new RetrievalPipeline(client, embeddingService, new Reranker(provider));

        const result = await pipeline.search(query, { ...config, maxResults });

        expect(embeddingService.embed).toHaveBeenCalledExactlyOnceWith(query, 1024);
        expect(embeddingService.deriveQueryEmbedding).not.toHaveBeenCalled();
        const storedEmbeddingCalls = execute.mock.calls.filter(([stmt]) =>
          statementSql(stmt).includes('SELECT memory_id, embedding FROM memory_embeddings WHERE memory_id IN'),
        );
        expect(storedEmbeddingCalls).toHaveLength(0);
        if (provider === 'cohere') {
          expect(fetch).toHaveBeenCalledTimes(1);
        } else {
          expect(result.memories.map((m) => m.id)).toEqual(baseline.memories.slice(0, maxResults).map((m) => m.id));
        }
      });

      it('makes one cold Ollama request and only one warm cache lookup for the query', async () => {
        await seedCandidates();
        const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
          if (url.endsWith('/api/tags')) {
            return Response.json({ models: [{ name: 'qwen3-embedding:4b' }] });
          }
          if (url.endsWith('/api/embeddings') && typeof options?.body === 'string') {
            const { prompt } = JSON.parse(options.body) as { prompt: string };
            const offset = Array.from(prompt).reduce((sum, char) => sum + char.charCodeAt(0), 0);
            const embedding = Array.from({ length: 2560 }, (_, i) => Math.sin(offset + i));
            return Response.json({ embedding });
          }
          throw new Error(`Unexpected URL: ${url}`);
        });
        vi.stubGlobal('fetch', fetchMock);
        const queryRequests = () => fetchMock.mock.calls.filter(([url, options]) =>
          url.endsWith('/api/embeddings') && typeof options?.body === 'string' && JSON.parse(options.body).prompt === query,
        );
        const embeddingService = new EmbeddingService(client, { provider: 'ollama' });
        await embeddingService.initialize();
        expect(embeddingService.getProvider()).toBe('ollama-4b');
        const pipeline = new RetrievalPipeline(client, embeddingService, new Reranker('ollama'));

        const cold = await pipeline.search(query, config);

        expect(cold.memories).toHaveLength(config.maxResults);
        expect(queryRequests()).toHaveLength(1);
        fetchMock.mockClear();
        const execute = vi.spyOn(client, 'execute');

        const warm = await pipeline.search(query, config);

        expect(warm.memories.map((m) => m.id)).toEqual(cold.memories.map((m) => m.id));
        expect(queryRequests()).toHaveLength(0);
        const cacheLookups = execute.mock.calls.filter(([stmt]) =>
          /^SELECT\b.*\bFROM embedding_cache\b/i.test(statementSql(stmt)),
        );
        expect(cacheLookups).toHaveLength(1);
      });
    });
  });

  it('works with different phases', async () => {
    await seedMemory(client, 'mem-001', 'workflow recipe for feature development', 'proj-a', 'workflow_recipe');

    const embeddingService = makeMockEmbeddingService();
    const reranker = new Reranker('none');
    const pipeline = new RetrievalPipeline(client, embeddingService, reranker);

    const phases = ['define', 'implement', 'validate', 'refine', 'explore', 'reflect'] as const;
    for (const phase of phases) {
      await expect(
        pipeline.search('workflow', { phase, projectId: 'proj-a' }),
      ).resolves.not.toThrow();
    }
  });
});

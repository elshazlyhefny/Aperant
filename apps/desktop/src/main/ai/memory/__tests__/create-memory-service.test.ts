// zeenha fork: test effective retrieval diagnostics without a hosted request or memory rebuild.
import type { Client } from '@libsql/client';
import { embed, embedMany } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryService } from '../create-memory-service';
import { getInMemoryClient } from '../db';

vi.mock('ai', () => ({ embed: vi.fn(), embedMany: vi.fn() }));

describe('createMemoryService', () => {
  let db: Client;
  const mockFetch = vi.fn<(url: string) => Promise<Response>>();

  beforeEach(async () => {
    mockFetch.mockReset().mockRejectedValue(new Error('Connection refused'));
    vi.stubGlobal('fetch', mockFetch);
    db = await getInMemoryClient();
  });

  afterEach(() => {
    db.close();
    vi.unstubAllGlobals();
  });

  it('reports keyword retrieval when Ollama is unreachable', async () => {
    const { embeddingProvider, retrieval } = await createMemoryService(db, undefined);

    expect(embeddingProvider).toBe('none');
    expect(retrieval).toEqual({
      mode: 'keyword',
      provider: 'none',
      reason: 'ollama_unreachable',
    });
  });

  it('reports hosted OpenAI retrieval without including the API key', async () => {
    const openaiApiKey = 'unused-test-key';
    const { embeddingProvider, retrieval } = await createMemoryService(db, {
      provider: 'openai',
      openaiApiKey,
    });

    expect(embeddingProvider).toBe('openai');
    expect(retrieval).toEqual({ mode: 'hosted_embeddings', provider: 'openai', hostedService: 'openai' });
    expect(JSON.stringify(retrieval)).not.toContain(openaiApiKey);
  });

  it('falls back from legacy OpenRouter without rebuilding stored memories', async () => {
    const contents = ['First private memory', 'Second private memory'];
    const now = new Date().toISOString();
    await db.batch(contents.map((content, i) => ({
      sql: `INSERT INTO memories (id, type, content, created_at, last_accessed_at, project_id)
            VALUES (?, 'gotcha', ?, ?, ?, 'test-project')`,
      args: [`mem-${i}`, content, now, now],
    })));
    const snapshotSql = 'SELECT COUNT(*) AS count, group_concat(content) AS contents FROM memories';
    const before = await db.execute(snapshotSql);
    expect(before.rows[0].count).toBe(contents.length);

    const ollamaBaseUrl = 'http://ollama.example.test:11434';
    const openaiApiKey = 'unused-test-key';
    mockFetch.mockImplementation(async (url) => {
      if (url !== `${ollamaBaseUrl}/api/tags`) throw new Error('Connection refused');
      return Response.json({ models: [{ name: 'qwen3-embedding:4b' }] });
    });
    const { retrieval } = await createMemoryService(db, {
      provider: 'openrouter',
      ollamaBaseUrl,
      openaiApiKey,
    });

    expect(retrieval).toEqual({
      mode: 'local_embeddings',
      provider: 'ollama-4b',
      reason: 'legacy_openrouter',
    });
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      `${ollamaBaseUrl}/api/tags`,
      'http://localhost:11434/api/tags', // The reranker keeps its own Ollama probe.
    ]);
    expect(embed).not.toHaveBeenCalled();
    expect(embedMany).not.toHaveBeenCalled();
    expect((await db.execute(snapshotSql)).rows).toEqual(before.rows);

    const serialized = JSON.stringify(retrieval);
    for (const value of [...contents, ollamaBaseUrl, openaiApiKey]) {
      expect(serialized).not.toContain(value);
    }
  });
});

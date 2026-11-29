/**
 * reranker.test.ts — Ollama provider ranks by cosine similarity of stored embeddings
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { Reranker, cosineSimilarity } from '../../retrieval/reranker';
import type { RerankerCandidate } from '../../retrieval/reranker';

function cand(id: string, embedding?: number[]): RerankerCandidate {
  return { memoryId: id, content: id, embedding };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('cosineSimilarity', () => {
  it('returns 1 for identical and 0 for orthogonal vectors', () => {
    expect(cosineSimilarity([1, 2], [1, 2])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
  });

  it('returns 0 for mismatched lengths or zero vectors', () => {
    expect(cosineSimilarity([1], [1, 2])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
  });
});

describe('Reranker.needsRerankInputs', () => {
  it.each([
    ['none', 2, false],
    ['none', 3, false],
    ['none', 4, false],
    ['cohere', 4, false],
    ['ollama', 2, false],
    ['ollama', 3, false],
    ['ollama', 4, true],
  ] as const)('for %s with %i candidates and topK 3 returns %s', (provider, count, expected) => {
    expect(new Reranker(provider).needsRerankInputs(count, 3)).toBe(expected);
  });

  it('does not need inputs by default', () => {
    expect(new Reranker().needsRerankInputs(10, 3)).toBe(false);
  });
});

describe('Reranker (ollama cosine)', () => {
  const query = [1, 0, 0];

  it('puts the nearest candidate first without calling fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const r = new Reranker('ollama');
    const result = await r.rerank(
      'q',
      [cand('far', [0, 1, 0]), cand('mid', [1, 1, 0]), cand('near', [1, 0.01, 0])],
      2,
      { queryEmbedding: query },
    );
    expect(result.map((x) => x.memoryId)).toEqual(['near', 'mid']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('truncates 1024-dim stored vectors to a 256-dim query', async () => {
    const q = new Array(256).fill(0);
    q[0] = 1;
    const make = (first: number, tailOnly = false) => {
      const v = new Array(1024).fill(0);
      v[0] = tailOnly ? 0 : first;
      v[1] = tailOnly ? 0 : 1 - first;
      v[900] = 100; // must be ignored by truncation
      return v;
    };
    const r = new Reranker('ollama');
    const result = await r.rerank(
      'q',
      [cand('b', make(0.1)), cand('a', make(1)), cand('c', make(0.5))],
      2,
      { queryEmbedding: q },
    );
    expect(result.map((x) => x.memoryId)).toEqual(['a', 'c']);
  });

  it('preserves near-tie rankings for derived and dedicated query vectors under Float32 rounding', async () => {
    const providerValue = (i: number) => Math.sin(i * 0.37) + 0.3 * Math.cos(i * 0.23);
    const full = Array.from({ length: 1024 }, (_, i) => providerValue(i));
    const derive = (embedding: number[]) => {
      const prefix = embedding.slice(0, 256);
      const norm = Math.hypot(...prefix);
      return prefix.map((value) => value / norm);
    };
    const derived = derive(full);
    // Model the dedicated cold embed(query, 256) path from a separate provider response.
    const coldPrefix = Array.from({ length: 256 }, (_, i) => providerValue(i));
    const coldNorm = Math.sqrt(coldPrefix.reduce((sum, value) => sum + value * value, 0));
    const dedicated = coldPrefix.map((value) => value / coldNorm);

    const candidates = Array.from({ length: 8 }, (_, j) => {
      const embedding = full.map((_, i) => Math.sin(i * 0.11 * (j + 1)) + 0.25 * Math.cos(i * 0.13 * (j + 2)));
      return cand(`other-${j}`, embedding);
    });
    const near = (noise: number) => full.map((value, i) => value + noise * Math.cos(i * 0.61));
    candidates.push(cand('near-second', near(0.041)), cand('near-first', near(0.04)));

    const roundTrip = (vector: number[]) => Array.from(new Float32Array(vector));
    const cachedCandidates = candidates.map(({ memoryId, embedding }) =>
      cand(memoryId, embedding && roundTrip(embedding)),
    );
    const reranker = new Reranker('ollama');
    const rank = (queryEmbedding: number[], inputs: RerankerCandidate[]) =>
      reranker.rerank('q', inputs, 5, { queryEmbedding });
    const baseline = await rank(dedicated, candidates);
    const ids = baseline.map(({ memoryId }) => memoryId);
    expect(ids.slice(0, 2)).toEqual(['near-first', 'near-second']);
    const gap = baseline[0].score - baseline[1].score;
    expect(gap).toBeGreaterThan(0);
    expect(gap).toBeLessThan(0.0001);

    const variants = [
      await rank(derived, candidates),
      await rank(roundTrip(dedicated), cachedCandidates),
      await rank(roundTrip(derived), cachedCandidates),
      await rank(derive(roundTrip(full)), cachedCandidates),
    ];
    for (const result of variants) {
      expect(result.map(({ memoryId }) => memoryId)).toEqual(ids);
      result.forEach(({ score }, i) => expect(score).toBeCloseTo(baseline[i].score, 6));
    }
  });

  it('passes through when the query embedding is missing', async () => {
    const r = new Reranker('ollama');
    const result = await r.rerank(
      'q',
      [cand('a', [0, 1, 0]), cand('b', [1, 0, 0]), cand('c', [1, 0, 0])],
      2,
    );
    expect(result.map((x) => x.memoryId)).toEqual(['a', 'b']);
  });

  it('passes through when stored vectors are shorter than the query', async () => {
    const r = new Reranker('ollama');
    const result = await r.rerank(
      'q',
      [cand('a', [0, 1]), cand('b', [1, 0]), cand('c', [1, 0])],
      2,
      { queryEmbedding: query },
    );
    expect(result.map((x) => x.memoryId)).toEqual(['a', 'b']);
  });

  it('passes through when fewer than 2 candidates are comparable', async () => {
    const r = new Reranker('ollama');
    const result = await r.rerank(
      'q',
      [cand('a'), cand('b', [1, 0, 0]), cand('c')],
      2,
      { queryEmbedding: query },
    );
    expect(result.map((x) => x.memoryId)).toEqual(['a', 'b']);
  });

  it('sorts candidates without embeddings last', async () => {
    const r = new Reranker('ollama');
    const result = await r.rerank(
      'q',
      [cand('none'), cand('far', [0, 1, 0]), cand('near', [1, 0, 0])],
      2,
      { queryEmbedding: query },
    );
    expect(result.map((x) => x.memoryId)).toEqual(['near', 'far']);
  });

  it('keeps original order for ties', async () => {
    const r = new Reranker('ollama');
    const result = await r.rerank(
      'q',
      [cand('a', [1, 0, 0]), cand('b', [2, 0, 0]), cand('c', [0, 1, 0])],
      2,
      { queryEmbedding: query },
    );
    expect(result.map((x) => x.memoryId)).toEqual(['a', 'b']);
  });
});

describe('Reranker passthrough', () => {
  it("provider 'none' returns positional order", async () => {
    const r = new Reranker('none');
    const result = await r.rerank(
      'q',
      [cand('a', [0, 1, 0]), cand('b', [1, 0, 0]), cand('c', [1, 0, 0])],
      2,
      { queryEmbedding: [1, 0, 0] },
    );
    expect(result.map((x) => x.memoryId)).toEqual(['a', 'b']);
    expect(result[0].score).toBeGreaterThan(result[1].score);
  });

  it('returns all candidates in order when length <= topK', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const r = new Reranker('ollama');
    const result = await r.rerank('q', [cand('a', [0, 1, 0]), cand('b', [1, 0, 0])], 5, {
      queryEmbedding: [1, 0, 0],
    });
    expect(result.map((x) => x.memoryId)).toEqual(['a', 'b']);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

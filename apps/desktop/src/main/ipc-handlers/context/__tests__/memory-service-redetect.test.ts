// zeenha fork: a missing embedding provider must not be cached for the whole app session.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ createMemoryService: vi.fn() }));
vi.mock('../../../settings-utils', () => ({ readSettingsFile: () => undefined }));
vi.mock('../../../ai/memory/db', () => ({ getMemoryClient: async () => ({}) }));
vi.mock('../../../ai/memory/create-memory-service', () => ({ createMemoryService: mocks.createMemoryService }));

import {
  getEmbeddingProvider,
  getMemoryRetrievalDiagnostics,
  getMemoryService,
  resetMemoryService,
} from '../memory-service-factory';

const keyword = { service: { id: 'keyword' }, embeddingProvider: 'none', retrieval: { mode: 'keyword' } };
const ollama = { service: { id: 'ollama' }, embeddingProvider: 'ollama-0.6b', retrieval: { mode: 'local_embeddings' } };

describe('getMemoryService provider re-detection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.createMemoryService.mockReset();
    resetMemoryService();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('picks up Ollama once it becomes available', async () => {
    mocks.createMemoryService.mockResolvedValueOnce(keyword).mockResolvedValueOnce(ollama);

    expect(await getMemoryService()).toBe(keyword.service);
    vi.advanceTimersByTime(59_999);
    expect(await getMemoryService()).toBe(keyword.service);
    expect(mocks.createMemoryService).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect(await getMemoryService()).toBe(ollama.service);
    expect(getEmbeddingProvider()).toBe('ollama-0.6b');
    expect(getMemoryRetrievalDiagnostics()).toEqual({ mode: 'local_embeddings' });
  });

  it('keeps a service that has an embedding provider', async () => {
    mocks.createMemoryService.mockResolvedValue(ollama);

    await getMemoryService();
    vi.advanceTimersByTime(3_600_000);
    expect(await getMemoryService()).toBe(ollama.service);
    expect(mocks.createMemoryService).toHaveBeenCalledTimes(1);
  });

  it('serves the previous service to calls made while detection runs', async () => {
    let finish: (value: typeof ollama) => void = () => undefined;
    mocks.createMemoryService
      .mockResolvedValueOnce(keyword)
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));

    await getMemoryService();
    vi.advanceTimersByTime(60_000);
    const redetected = getMemoryService();
    expect(await getMemoryService()).toBe(keyword.service);
    finish(ollama);
    expect(await redetected).toBe(ollama.service);
    expect(mocks.createMemoryService).toHaveBeenCalledTimes(2);
  });

  it('keeps the previous service when detection fails', async () => {
    mocks.createMemoryService.mockResolvedValueOnce(keyword).mockRejectedValueOnce(new Error('db busy'));

    await getMemoryService();
    vi.advanceTimersByTime(60_000);
    expect(await getMemoryService()).toBe(keyword.service);
    expect(getMemoryRetrievalDiagnostics()).toEqual({ mode: 'keyword' });
  });
});

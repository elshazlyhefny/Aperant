import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchProviderUsage, type FetchProviderUsageParams } from './usage-api-client';
import type { ApiProvider } from '../../../shared/utils/provider-detection';

const log = { debugLog: vi.fn(), traceLog: vi.fn() };

function jsonResponse(status: number, body: unknown, ok = status >= 200 && status < 300) {
  return {
    ok,
    status,
    statusText: String(status),
    headers: { get: () => 'application/json' },
    json: async () => body
  } as unknown as Response;
}

const anthropicBody = {
  five_hour: { utilization: 42, resets_at: '2030-01-01T00:00:00Z' },
  seven_day: { utilization: 10, resets_at: '2030-01-05T00:00:00Z' }
};

function run(provider: ApiProvider = 'anthropic', baseUrl = 'https://api.anthropic.com') {
  return fetchProviderUsage({
    credential: 'tok-123',
    provider,
    baseUrl,
    profileId: 'p1',
    profileName: 'P1',
    profileEmail: 'a@b.c',
    log
  });
}

function runCodex(overrides: Partial<FetchProviderUsageParams> = {}) {
  return fetchProviderUsage({
    credential: 'codex-test-token',
    provider: 'openai',
    baseUrl: 'https://chatgpt.com',
    profileId: 'p1',
    profileName: 'Codex',
    log,
    ...overrides,
  });
}

describe('fetchProviderUsage', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns ok with normalized usage on 200', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, anthropicBody));
    const outcome = await run();
    expect(outcome.kind).toBe('ok');
    if (outcome.kind === 'ok') {
      expect(outcome.usage.profileId).toBe('p1');
      expect(outcome.usage.sessionPercent).toBe(42);
    }
  });

  it('returns rate-limited on 429', async () => {
    fetchMock.mockResolvedValue(jsonResponse(429, {}));
    expect(await run()).toEqual({ kind: 'rate-limited' });
  });

  it.each([401, 403])('throws auth failure with statusCode on %i', async (status) => {
    fetchMock.mockResolvedValue(jsonResponse(status, {}));
    await expect(run()).rejects.toMatchObject({
      message: `API Auth Failure: ${status} (anthropic)`,
      statusCode: status
    });
  });

  it('throws when the error body indicates an auth failure', async () => {
    fetchMock.mockResolvedValue(jsonResponse(500, { error: 'Invalid token supplied' }));
    await expect(run()).rejects.toMatchObject({ statusCode: 500, detectedInBody: true });
  });

  it('returns failed with cooldown on non-auth 500', async () => {
    fetchMock.mockResolvedValue(jsonResponse(500, { error: 'boom' }));
    expect(await run()).toEqual({ kind: 'failed', cooldown: true });
  });

  it('returns failed with cooldown when the error body is unparseable', async () => {
    fetchMock.mockResolvedValue({
      ...jsonResponse(500, {}),
      json: async () => {
        throw new Error('bad json');
      }
    });
    expect(await run()).toEqual({ kind: 'failed', cooldown: true });
  });

  it('blocks unauthorized domains without cooldown and without fetching', async () => {
    const outcome = await run('anthropic', 'https://evil.example.com');
    expect(outcome.kind === 'failed' || outcome.kind === 'unsupported').toBe(true);
    if (outcome.kind === 'failed') expect(outcome.cooldown).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'https://api.anthropic.com',
    'http://chatgpt.com',
    'https://chatgpt.com:8443',
  ])('blocks sending a Codex credential to %s', async (baseUrl) => {
    expect(await runCodex({ baseUrl })).toEqual({ kind: 'unsupported' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns unsupported for an unknown provider', async () => {
    expect(await run('unknown' as ApiProvider, 'https://example.com')).toEqual({ kind: 'unsupported' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends Bearer auth, content type and anthropic extras', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, anthropicBody));
    await run();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer tok-123',
      'Content-Type': 'application/json',
      'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
      'anthropic-version': '2023-06-01'
    });
  });

  it('sends only generic headers for zai', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: { limits: [] } }));
    await run('zai', 'https://api.z.ai/api/anthropic');
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.Authorization).toBe('Bearer tok-123');
    expect(init.headers['anthropic-beta']).toBeUndefined();
  });

  it.each([401, 403])('throws an error with statusCode %i for openrouter auth failure', async (status) => {
    fetchMock.mockResolvedValue(jsonResponse(status, {}));
    await expect(run('openrouter', 'https://openrouter.ai/api')).rejects.toMatchObject({ statusCode: status });
  });

  it('shares Codex polls across callers and reports a weekly-only primary window correctly', async () => {
    const now = new Date('2026-12-01T00:00:00Z');
    vi.setSystemTime(now);
    const body = {
      rate_limit: {
        primary_window: { used_percent: 98, limit_window_seconds: 604800, reset_at: 1796688000 },
        secondary_window: null,
      },
    };
    fetchMock.mockResolvedValue(jsonResponse(200, body));

    const [active, inactive] = await Promise.all([
      runCodex({ baseUrl: 'https://chatgpt.com/backend-api/codex?custom=profile-setting' }),
      runCodex({ profileId: 'p2', reuseCachedCodexUsage: true }),
    ]);
    expect(active).toMatchObject({ kind: 'ok', usage: {
      profileId: 'p1', sessionPercent: 0, weeklyPercent: 98, limitType: 'weekly',
      weeklyResetTimestamp: '2026-12-08T00:00:00.000Z', fetchedAt: now,
    } });
    expect(inactive).toMatchObject({ kind: 'ok', usage: { profileId: 'p2', fetchedAt: now } });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith('https://chatgpt.com/backend-api/wham/usage', expect.objectContaining({
      redirect: 'error', signal: expect.any(AbortSignal),
    }));

    vi.setSystemTime(now.getTime() + 4 * 60_000);
    expect(await runCodex({ profileName: 'Renamed', reuseCachedCodexUsage: true })).toMatchObject({
      kind: 'ok', usage: { profileName: 'Renamed', fetchedAt: now },
    });
    expect(fetchMock).toHaveBeenCalledOnce();

    vi.setSystemTime(now.getTime() + 5 * 60_000);
    await runCodex({ reuseCachedCodexUsage: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await runCodex({ credential: 'new-sign-in', reuseCachedCodexUsage: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await runCodex({ credential: 'new-sign-in' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('backs off inactive Codex requests after a 429 and rejects unusable quota data', async () => {
    const start = Date.parse('2026-12-01T00:00:00Z');
    vi.setSystemTime(start);
    const account = { credential: 'quota-test-token', reuseCachedCodexUsage: true };
    fetchMock.mockResolvedValueOnce(jsonResponse(429, {})).mockResolvedValue(jsonResponse(200, { rate_limit: null }));

    expect(await runCodex(account)).toEqual({ kind: 'rate-limited' });
    vi.setSystemTime(start + 9 * 60_000);
    expect(await runCodex(account)).toEqual({ kind: 'rate-limited' });
    expect(fetchMock).toHaveBeenCalledOnce();

    vi.setSystemTime(start + 10 * 60_000);
    expect(await runCodex(account)).toEqual({ kind: 'failed', cooldown: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

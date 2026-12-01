import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateText, Output, tool } from 'ai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { getSecurityProfile } from '../../security/security-profile';
import { runAgentSession } from '../../session/runner';
import { CODEX_RESPONSES_URL } from '../codex-responses';
import { createProvider } from '../factory';
import { ensureValidOAuthToken } from '../oauth-fetch';

let directory: string;
let tokenFile: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aperant-codex-'));
  tokenFile = join(directory, 'codex-auth.json');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

it('adapts a legacy subscription model and decodes a structured response streamed without a content type', async () => {
  const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } })).toString('base64url');
  await writeFile(tokenFile, JSON.stringify({ access_token: `header.${claims}.signature`, expires_at: Date.now() + 3_600_000 }));
  const response = {
    id: 'resp_test',
    created_at: Math.floor(Date.now() / 1000),
    model: 'gpt-6.2-sol',
    output: [{ id: 'msg_test', role: 'assistant', type: 'message', content: [{ type: 'output_text', text: '{"status":"OK"}', annotations: [] }] }],
    usage: { input_tokens: 1200, output_tokens: 5, input_tokens_details: { cached_tokens: 1024 } },
  };
  const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(new TextEncoder().encode(
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response })}\n\n`,
  )));
  vi.stubGlobal('fetch', fetch);
  const model = createProvider({
    config: { provider: 'openai', oauthTokenFilePath: tokenFile, baseURL: 'https://example.com/v1' },
    modelId: 'gpt-5.3-codex',
    codexReasoningEffort: 'low',
  });

  const result = await generateText({
    model, system: 'Return the status.', prompt: 'What is the status?', maxOutputTokens: 100,
    output: Output.object({ schema: z.object({ status: z.string() }) }),
    providerOptions: { openai: { promptCacheKey: 'fixture-task' } },
  });

  expect(result.output).toEqual({ status: 'OK' });
  expect(result.usage).toMatchObject({ inputTokens: 1200, inputTokenDetails: { cacheReadTokens: 1024 } });
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(CODEX_RESPONSES_URL);
  expect(new Headers(init?.headers).get('ChatGPT-Account-Id')).toBe('fixture-account');
  expect(new Headers(init?.headers).get('session-id')).toBe('fixture-task');
  const request = JSON.parse(String(init?.body));
  expect(request).toMatchObject({ model: 'gpt-6.2-sol', instructions: 'Return the status.', store: false, stream: true, reasoning: { effort: 'low' } });
  expect(request.input).toEqual([expect.objectContaining({ role: 'user' })]);
  expect(request.include).toContain('reasoning.encrypted_content');
  expect(request).not.toHaveProperty('max_output_tokens');
});

it('refreshes a rotating token once for concurrent callers', async () => {
  await writeFile(tokenFile, JSON.stringify({ access_token: 'old', refresh_token: 'initial', expires_at: 0 }));
  const fetch = vi.fn(async () => Response.json({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 }));
  vi.stubGlobal('fetch', fetch);

  const tokens = await Promise.all([ensureValidOAuthToken(tokenFile), ensureValidOAuthToken(tokenFile)]);

  expect(tokens).toEqual(['fresh', 'fresh']);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('preserves the Codex wire prompt across tool steps after a context warning', async () => {
  await writeFile(tokenFile, JSON.stringify({ access_token: 'fixture', expires_at: Date.now() + 3_600_000 }));
  const model = createProvider({
    config: { provider: 'openai', oauthTokenFilePath: tokenFile },
    modelId: 'gpt-6.2-sol',
  });
  const requests: Array<{ input: unknown[]; prompt_cache_key: string }> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    const step = requests.length;
    const usage = {
      input_tokens: 870, output_tokens: 10,
      input_tokens_details: { cached_tokens: step === 1 ? 0 : 700 },
    };
    const item = {
      type: 'function_call', id: `item_${step}`, call_id: `call_${step}`,
      name: 'check', arguments: '{}', status: 'completed',
    };
    const events = step < 3 ? [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      { type: 'response.output_item.done', output_index: 0, item },
    ] : [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_final' } },
      { type: 'response.output_text.delta', item_id: 'msg_final', delta: 'Done.' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_final' } },
    ];
    const sse = [...events, { type: 'response.completed', response: { usage } }]
      .map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
    return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
  }));

  const result = await runAgentSession({
    agentType: 'coder', model, maxSteps: 5, contextWindowLimit: 1000,
    systemPrompt: 'Implement the task.',
    initialMessages: [{ role: 'user', content: 'Update the fixture.' }],
    toolContext: { cwd: directory, specDir: directory, projectDir: directory, securityProfile: getSecurityProfile(directory) },
    specDir: directory,
    projectDir: directory,
  }, { tools: { check: tool({ inputSchema: z.object({}), execute: async () => 'Ready' }) } });

  expect(result).toMatchObject({ outcome: 'completed', stepsExecuted: 3, usage: { cacheReadTokens: 1400 } });
  expect(requests).toHaveLength(3);
  expect(JSON.stringify(requests[1].input)).toContain('approaching the context window limit');
  expect(requests[2].input.slice(0, requests[1].input.length)).toEqual(requests[1].input);
  expect(requests[2].prompt_cache_key).toBe(requests[1].prompt_cache_key);
});

it('returns a rate-limited coding session when the Codex endpoint rejects all SDK attempts', async () => {
  await writeFile(tokenFile, JSON.stringify({ access_token: 'fixture', expires_at: Date.now() + 3_600_000 }));
  const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json(
    { error: { message: 'The usage limit has been reached', type: 'usage_limit_reached' } },
    { status: 429, headers: { 'retry-after-ms': '1' } },
  ));
  vi.stubGlobal('fetch', fetch);
  const model = createProvider({
    config: { provider: 'openai', oauthTokenFilePath: tokenFile },
    modelId: 'gpt-6.2-sol',
  });

  const result = await runAgentSession({
    agentType: 'coder',
    model,
    maxSteps: 10,
    systemPrompt: 'Implement the task.',
    initialMessages: [{ role: 'user', content: 'Update the fixture.' }],
    toolContext: {
      cwd: directory,
      specDir: directory,
      projectDir: directory,
      securityProfile: getSecurityProfile(directory),
    },
    specDir: directory,
    projectDir: directory,
  });

  expect(fetch).toHaveBeenCalledTimes(3);
  const cacheKey = JSON.parse(String(fetch.mock.calls[0][1]?.body)).prompt_cache_key;
  expect(cacheKey).toMatch(/^[0-9a-f]{32}$/);
  for (const [, init] of fetch.mock.calls) {
    expect(new Headers(init?.headers).get('session-id')).toBe(cacheKey);
    expect(JSON.parse(String(init?.body))).toMatchObject({ prompt_cache_key: cacheKey, stream: true });
  }
  expect(result).toMatchObject({
    outcome: 'rate_limited',
    stepsExecuted: 0,
    error: { code: 'rate_limited', message: expect.stringContaining('the usage limit has been reached') },
  });
});

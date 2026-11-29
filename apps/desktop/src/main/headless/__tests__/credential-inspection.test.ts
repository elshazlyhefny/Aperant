/** zeenha fork: local account inspection shared by headless preflight and desktop readiness. */
import { describe, expect, it } from 'vitest';
import type { ProviderAccount } from '../../../shared/types/provider-account';
import { detectProviderFromModel, hasValue, inspectAccountLocally, orderQueue } from '../credential-inspection';

function account(overrides: Partial<ProviderAccount>): ProviderAccount {
  return {
    id: 'a', provider: 'anthropic', name: 'Account', authType: 'api-key', billingModel: 'pay-per-use',
    createdAt: 0, updatedAt: 0, ...overrides,
  };
}

describe('inspectAccountLocally', () => {
  it('accepts an API key account', () => {
    expect(inspectAccountLocally(account({ id: 'k', apiKey: 'sk-x' }))).toMatchObject({
      provider: 'anthropic', source: 'account:k', status: 'valid',
    });
  });

  it('rejects a key the provider rejected', () => {
    expect(inspectAccountLocally(account({ apiKey: 'sk-x', keyStatus: 'rejected' }))).toBeUndefined();
  });

  it('rejects an empty or blank key', () => {
    expect(inspectAccountLocally(account({ apiKey: '' }))).toBeUndefined();
    expect(inspectAccountLocally(account({ apiKey: '   ' }))).toBeUndefined();
    expect(inspectAccountLocally(account({}))).toBeUndefined();
  });

  it('treats Claude OAuth with a profile id as unverified', () => {
    expect(inspectAccountLocally(account({ authType: 'oauth', claudeProfileId: 'p' }))).toMatchObject({
      status: 'unverified',
    });
  });

  it('rejects Claude OAuth without a profile id', () => {
    expect(inspectAccountLocally(account({ authType: 'oauth' }))).toBeUndefined();
  });

  it('only accepts Codex OAuth when the caller says so', () => {
    const codex = account({ provider: 'openai', authType: 'oauth' });
    expect(inspectAccountLocally(codex)).toBeUndefined();
    expect(inspectAccountLocally(codex, { codexTokenFileExists: false })).toBeUndefined();
    expect(inspectAccountLocally(codex, { codexTokenFileExists: true })).toMatchObject({
      status: 'unverified', message: 'Codex token file exists; contents and expiry were not checked',
    });
    expect(inspectAccountLocally(codex, { treatCodexOauthAsUnverified: true })).toMatchObject({ status: 'unverified' });
  });

  it('accepts a provider that needs no credentials', () => {
    expect(inspectAccountLocally(account({ provider: 'ollama', authType: 'api-key' }))).toMatchObject({
      provider: 'ollama', status: 'valid',
    });
  });
});

describe('orderQueue', () => {
  const a = account({ id: 'a', provider: 'anthropic' });
  const b = account({ id: 'b', provider: 'openai' });
  const c = account({ id: 'c', provider: 'anthropic' });
  const d = account({ id: 'd', provider: 'openai' });

  it('follows the priority order and appends unknown ids', () => {
    expect(orderQueue([a, b, c, d], ['c', 'missing', 'b'], null).map((x) => x.id)).toEqual(['c', 'b', 'a', 'd']);
  });

  it('promotes the preferred provider without changing the order inside each group', () => {
    expect(orderQueue([a, b, c, d], ['c', 'b'], 'openai').map((x) => x.id)).toEqual(['b', 'd', 'c', 'a']);
  });
});

describe('helpers', () => {
  it('detects the provider from a model id', () => {
    expect(detectProviderFromModel('claude-sonnet-4-5')).toBe('anthropic');
    expect(detectProviderFromModel('unknown-model')).toBeUndefined();
  });

  it('hasValue only accepts non-blank strings', () => {
    expect(hasValue('x')).toBe(true);
    expect(hasValue(' ')).toBe(false);
    expect(hasValue(undefined)).toBe(false);
    expect(hasValue(1)).toBe(false);
  });
});

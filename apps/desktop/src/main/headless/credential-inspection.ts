/**
 * zeenha fork: local-only provider account inspection shared by headless preflight and
 * the desktop readiness check. It never reads files, the keychain or the network.
 */

import type { ProviderAccount } from '../../shared/types/provider-account';
import { NO_AUTH_PROVIDERS } from '../ai/auth/types';
import { MODEL_PROVIDER_MAP } from '../ai/config/types';
import type { SupportedProvider } from '../ai/providers/types';

export interface LocalCredential {
  provider: string;
  source: string;
  status: 'valid' | 'unverified';
  message: string;
}

export interface InspectAccountOptions {
  /** Headless only: the configured Codex token file exists (checked lazily by the caller). */
  codexTokenFileExists?: boolean;
  /** Desktop readiness only: count a Codex OAuth account as unverified without touching the token file. */
  treatCodexOauthAsUnverified?: boolean;
}

// Use the same prefix map as factory.detectProviderFromModel without loading provider SDKs or OAuth.
export function detectProviderFromModel(model: string): SupportedProvider | undefined {
  return Object.entries(MODEL_PROVIDER_MAP).find(([prefix]) => model.startsWith(prefix))?.[1];
}

export function hasValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Match the runtime's priority order, then promote accounts of the preferred provider. */
export function orderQueue(accounts: ProviderAccount[], priorityOrder: string[], preferred: string | null): ProviderAccount[] {
  const ordered = priorityOrder
    .map((id) => accounts.find((account) => account.id === id))
    .filter((account): account is ProviderAccount => account !== undefined);
  ordered.push(...accounts.filter((account) => !priorityOrder.includes(account.id)));
  return preferred
    ? [...ordered.filter((account) => account.provider === preferred), ...ordered.filter((account) => account.provider !== preferred)]
    : ordered;
}

export function inspectAccountLocally(account: ProviderAccount, opts?: InspectAccountOptions): LocalCredential | undefined {
  const { provider } = account;
  const source = typeof account.id === 'string' ? `account:${account.id}` : 'none';
  if (NO_AUTH_PROVIDERS.has(provider)) {
    return { provider, source, status: 'valid', message: `${provider} does not require credentials` };
  }
  if (account.authType === 'api-key' && hasValue(account.apiKey) && account.keyStatus !== 'rejected') {
    return { provider, source, status: 'valid', message: `API key configured in a ${provider} account` };
  }
  if (account.authType === 'oauth') {
    if (provider === 'openai' && opts?.codexTokenFileExists) {
      return { provider, source, status: 'unverified', message: 'Codex token file exists; contents and expiry were not checked' };
    }
    if (provider === 'openai' && opts?.treatCodexOauthAsUnverified) {
      return { provider, source, status: 'unverified', message: 'Codex OAuth account configured; the token file was not checked' };
    }
    if (provider === 'anthropic' && hasValue(account.claudeProfileId)) {
      return { provider, source, status: 'unverified', message: 'Claude OAuth profile configured; the OS keychain was not checked' };
    }
  }
  return undefined;
}

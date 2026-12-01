/**
 * Provider-account usage (Codex / Z.AI / OpenRouter accounts stored in settings.json
 * `providerAccounts`, outside ClaudeProfileManager).
 */

import type { ClaudeUsageSnapshot, ProfileUsageSummary } from '../../../shared/types/agent';
import type { ProviderAccount } from '../../../shared/types/provider-account';
import { isSecretEnvelope } from '../../../shared/utils/secret-envelope';
import { readSettingsFileAsync } from '../../settings-utils';
import { ensureValidCodexToken } from '../../ai/auth/codex-oauth';
import { calculateAvailabilityScore } from './availability-score';
import { zaiAdapter } from './providers/zai';
import { openrouterAdapter } from './providers/openrouter';
import { fetchProviderUsage } from './usage-api-client';
import type { UsageLogger } from './usage-log';

export interface ProviderAccountUsageSource {
  provider: 'openai' | 'zai' | 'openrouter';
  /** Which settings accounts this source handles */
  accountFilter(account: ProviderAccount): boolean;
  /** How `needsReauthentication` is derived when reusing currentUsage */
  currentUsageNeedsReauth: 'copy' | 'false';
  /** Fetch usage for an account that is not the currently-monitored one */
  fetchInactiveUsage(account: ProviderAccount, options: AppendProviderAccountUsageOptions): Promise<ClaudeUsageSnapshot | null>;
  /** Label used in the failure log message */
  label: string;
}

export const codexUsageSource: ProviderAccountUsageSource = {
  provider: 'openai',
  label: 'Codex',
  accountFilter: (account) => account.provider === 'openai' && account.authType === 'oauth',
  currentUsageNeedsReauth: 'copy',
  async fetchInactiveUsage(account, { forceRefresh, log, traceLog }) {
    const token = await ensureValidCodexToken();
    if (!token) return null;
    const outcome = await fetchProviderUsage({
      credential: token,
      provider: 'openai',
      baseUrl: 'https://chatgpt.com',
      profileId: account.id,
      profileName: account.name,
      profileEmail: account.email,
      log: { debugLog: log, traceLog: traceLog ?? (() => {}) },
      reuseCachedCodexUsage: !forceRefresh,
    });
    return outcome.kind === 'ok' ? outcome.usage : null;
  },
};

/** zeenha fork: skip usage requests when a saved key could not be decrypted. */
function usableApiKey({ apiKey }: ProviderAccount): string | undefined {
  return typeof apiKey === 'string' && apiKey.length > 0 && !isSecretEnvelope(apiKey) ? apiKey : undefined;
}

export const zaiUsageSource: ProviderAccountUsageSource = {
  provider: 'zai',
  label: 'Z.AI',
  accountFilter: (account) => account.provider === 'zai' && !!usableApiKey(account),
  currentUsageNeedsReauth: 'false',
  async fetchInactiveUsage(account) {
    const apiKey = usableApiKey(account);
    if (!apiKey) return null;
    // Quirk preserved: raw Authorization header (no Bearer prefix)
    const response = await fetch('https://api.z.ai/api/monitor/usage/quota/limit', {
      headers: {
        'Authorization': apiKey,
      },
    });
    if (!response.ok) return null;
    const json = await response.json();
    // Z.AI wraps response in a data field
    const rawData = json.data ?? json;
    return zaiAdapter.normalize(rawData, { profileId: account.id, profileName: account.name }, json);
  },
};

export const openrouterUsageSource: ProviderAccountUsageSource = {
  provider: 'openrouter',
  label: 'OpenRouter',
  accountFilter: (account) => account.provider === 'openrouter' && !!usableApiKey(account),
  currentUsageNeedsReauth: 'false',
  async fetchInactiveUsage(account) {
    const apiKey = usableApiKey(account);
    if (!apiKey) return null;
    const response = await fetch('https://openrouter.ai/api/v1/key', {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
      },
    });
    if (!response.ok) return null;
    const json = await response.json();
    return openrouterAdapter.normalize(
      openrouterAdapter.extractData(json),
      { profileId: account.id, profileName: account.name, profileEmail: account.email },
      json
    );
  },
};

export interface AppendProviderAccountUsageOptions {
  currentUsage: ClaudeUsageSnapshot | null | undefined;
  log: (message: string, data?: unknown) => void;
  traceLog?: UsageLogger['traceLog'];
  forceRefresh?: boolean;
}

/**
 * Append provider accounts handled by `source` to `allProfiles`.
 */
export async function appendProviderAccountUsage(
  allProfiles: ProfileUsageSummary[],
  source: ProviderAccountUsageSource,
  options: AppendProviderAccountUsageOptions
): Promise<void> {
  const { currentUsage, log } = options;
  try {
    const appSettings = await readSettingsFileAsync();
    if (!appSettings) return;

    const providerAccounts = appSettings.providerAccounts ?? [];

    for (const account of providerAccounts) {
      if (!source.accountFilter(account)) continue;
      // Skip if already present
      if (allProfiles.some(p => p.profileId === account.id)) continue;

      // If this account matches currentUsage, use that data
      if (currentUsage && currentUsage.profileId === account.id) {
        const s = currentUsage;
        allProfiles.push({
          profileId: s.profileId,
          profileName: s.profileName || account.name,
          profileEmail: s.profileEmail,
          sessionPercent: s.sessionPercent,
          weeklyPercent: s.weeklyPercent,
          sessionResetTimestamp: s.sessionResetTimestamp,
          weeklyResetTimestamp: s.weeklyResetTimestamp,
          isAuthenticated: true,
          isRateLimited: s.sessionPercent >= 95 || s.weeklyPercent >= 95,
          rateLimitType: s.limitType,
          availabilityScore: calculateAvailabilityScore(s.sessionPercent, s.weeklyPercent, false, undefined, true),
          isActive: true,
          lastFetchedAt: s.fetchedAt instanceof Date ? s.fetchedAt.toISOString() : undefined,
          needsReauthentication: source.currentUsageNeedsReauth === 'copy' ? s.needsReauthentication : false,
        });
        continue;
      }

      // Inactive account — try to fetch its usage
      try {
        const n = await source.fetchInactiveUsage(account, options);
        if (n) {
          allProfiles.push({
            profileId: account.id,
            profileName: account.name,
            profileEmail: n.profileEmail,
            sessionPercent: n.sessionPercent,
            weeklyPercent: n.weeklyPercent,
            sessionResetTimestamp: n.sessionResetTimestamp,
            weeklyResetTimestamp: n.weeklyResetTimestamp,
            isAuthenticated: true,
            isRateLimited: n.sessionPercent >= 95 || n.weeklyPercent >= 95,
            rateLimitType: n.limitType,
            availabilityScore: calculateAvailabilityScore(n.sessionPercent, n.weeklyPercent, false, undefined, true),
            isActive: false,
            lastFetchedAt: n.fetchedAt.toISOString(),
            needsReauthentication: false,
          });
          continue;
        }
      } catch {
        // Fetch failed — add minimal entry below
      }

      // No data available — add minimal entry so the account appears in the list
      allProfiles.push({
        profileId: account.id,
        profileName: account.name,
        sessionPercent: 0,
        weeklyPercent: 0,
        isAuthenticated: true,
        isRateLimited: false,
        availabilityScore: 100,
        isActive: false,
      });
    }
  } catch (error) {
    log(`[UsageMonitor] Failed to append ${source.label} accounts:`, error);
  }
}

/**
 * Generic provider usage HTTP client.
 *
 * Performs the request, response classification and normalization for any
 * registered provider adapter. The monitor owns polling and failover. Codex
 * account lists can reuse the most recent request for the same credential.
 */

import { createHash } from 'node:crypto';
import type { ApiProvider } from '../../../shared/utils/provider-detection';
import { getUsageEndpoint } from './endpoints';
import { getAllowedUsageDomains, getUsageProviderAdapter } from './providers/registry';
import type { ProviderUsageOutcome, UsageProviderAdapter } from './types';
import { getCredentialFingerprint, type UsageLogger } from './usage-log';

const ALLOWED_USAGE_API_DOMAINS = getAllowedUsageDomains();

// Common auth error patterns in provider error response bodies
const AUTH_ERROR_PATTERNS = [
  'unauthorized',
  'authentication',
  'invalid token',
  'invalid api key',
  'expired token',
  'forbidden',
  'access denied',
  'credentials',
  'auth failed'
];

export interface FetchProviderUsageParams {
  credential: string;
  provider: ApiProvider;
  baseUrl: string;
  profileId: string;
  profileName: string;
  profileEmail?: string;
  log: UsageLogger;
  /** Inactive Codex accounts can reuse a snapshot until the next poll or manual refresh. */
  reuseCachedCodexUsage?: boolean;
}

type UsageResponse = Exclude<ProviderUsageOutcome, { kind: 'ok' }> |
  { kind: 'ok'; data: unknown; fetchedAt: Date };

interface CodexUsageRequest {
  key: string;
  expiresAt: number;
  response: Promise<UsageResponse>;
}

// Desktop Codex sign-in uses one token file. A single entry bounds retained data
// and lets the active poll and the account list share requests for that credential.
let codexUsageRequest: CodexUsageRequest | undefined;

function requestCodexUsage(
  params: FetchProviderUsageParams,
  endpoint: string,
  adapter: UsageProviderAdapter
): Promise<UsageResponse> {
  const key = createHash('sha256').update(params.credential).update('\0').update(endpoint).digest('hex');
  const cached = codexUsageRequest;
  if (cached?.key === key && (cached.expiresAt === Infinity ||
    (params.reuseCachedCodexUsage && Date.now() < cached.expiresAt))) {
    return cached.response;
  }

  const entry: CodexUsageRequest = {
    key,
    expiresAt: Infinity,
    response: requestUsage(params, endpoint, adapter).then(outcome => {
      const minutes = outcome.kind === 'ok' ? 5 : outcome.kind === 'rate-limited' ? 10 : 2;
      entry.expiresAt = Date.now() + minutes * 60_000;
      return outcome;
    }, (error: unknown) => {
      entry.expiresAt = Date.now() + 2 * 60_000;
      throw error;
    })
  };
  codexUsageRequest = entry;
  return entry.response;
}

/**
 * Fetch and normalize usage for a provider.
 *
 * Auth failures (401/403 or detected in the error body) are thrown as errors
 * carrying `statusCode`. Network and parse errors also propagate as throws.
 */
export async function fetchProviderUsage(params: FetchProviderUsageParams): Promise<ProviderUsageOutcome> {
  const { provider, baseUrl, profileId, profileName, profileEmail, log } = params;
  const { debugLog, traceLog } = log;

  const usageEndpoint = getUsageEndpoint(provider, baseUrl);
  const adapter = getUsageProviderAdapter(provider);
  if (!usageEndpoint || !adapter) {
    debugLog('[UsageMonitor] Unknown provider - no usage endpoint configured:', {
      provider,
      baseUrl,
      profileId
    });
    return { kind: 'unsupported' };
  }

  // Security: Only allow requests to known provider domains
  let endpointHostname: string;
  try {
    endpointHostname = new URL(usageEndpoint).hostname;
  } catch {
    console.error('[UsageMonitor] Invalid usage endpoint URL:', usageEndpoint);
    return { kind: 'failed', cooldown: false };
  }

  if (!ALLOWED_USAGE_API_DOMAINS.has(endpointHostname)) {
    console.error('[UsageMonitor] Blocked request to unauthorized domain:', endpointHostname, {
      allowedDomains: Array.from(ALLOWED_USAGE_API_DOMAINS)
    });
    return { kind: 'failed', cooldown: false };
  }

  const response = provider === 'openai'
    ? await requestCodexUsage(params, usageEndpoint, adapter)
    : await requestUsage(params, usageEndpoint, adapter);
  if (response.kind !== 'ok') return response;

  const responseData = adapter.extractData(response.data);
  const normalizedUsage = adapter.normalize(responseData, { profileId, profileName, profileEmail }, response.data);

  if (!normalizedUsage) {
    traceLog('[UsageMonitor:TRACE] Failed to normalize response from ' + provider);
    return { kind: 'failed', cooldown: true };
  }

  traceLog('[UsageMonitor:API_FETCH] Fetch completed - usage:', {
    profileId,
    profileName,
    email: normalizedUsage.profileEmail,
    provider,
    sessionPercent: normalizedUsage.sessionPercent,
    weeklyPercent: normalizedUsage.weeklyPercent,
    limitType: normalizedUsage.limitType
  });

  return { kind: 'ok', usage: { ...normalizedUsage, fetchedAt: response.fetchedAt } };
}

async function requestUsage(
  { credential, provider, profileId, log }: FetchProviderUsageParams,
  usageEndpoint: string,
  adapter: UsageProviderAdapter
): Promise<UsageResponse> {
  const { traceLog } = log;
  traceLog('[UsageMonitor:API_FETCH] API request:', {
    endpoint: usageEndpoint,
    profileId,
    credentialFingerprint: getCredentialFingerprint(credential)
  });

  // All providers use Bearer token authentication (RFC 6750)
  // CodeQL: validate credential is a non-empty string before use
  const safeCredential = typeof credential === 'string' && credential.length > 0 ? credential : '';
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${safeCredential}`,
    'Content-Type': 'application/json',
    ...(await adapter.buildHeaders(credential))
  };

  const response = await fetch(usageEndpoint, {
    method: 'GET',
    headers,
    ...(provider === 'openai' ? { signal: AbortSignal.timeout(15_000), redirect: 'error' as const } : {})
  });

  if (!response.ok) {
    console.error('[UsageMonitor] API error:', response.status, response.statusText, {
      provider,
      endpoint: usageEndpoint
    });

    if (response.status === 429) {
      return { kind: 'rate-limited' };
    }

    // Auth failures via status code (works for all providers)
    if (response.status === 401 || response.status === 403) {
      const error = new Error(`API Auth Failure: ${response.status} (${provider})`);
      (error as any).statusCode = response.status;
      throw error;
    }

    // For other error statuses, parse the body to detect auth failures
    let errorData: any;
    try {
      errorData = await response.json();
    } catch (parseError) {
      traceLog('[UsageMonitor:AUTH_DETECTION] Could not parse error response body:', {
        provider,
        status: response.status,
        parseError
      });
      return { kind: 'failed', cooldown: true };
    }

    traceLog('[UsageMonitor:AUTH_DETECTION] Checking error response for auth failure:', {
      provider,
      status: response.status,
      errorData
    });

    const errorText = JSON.stringify(errorData).toLowerCase();
    const hasAuthError = AUTH_ERROR_PATTERNS.some(pattern => errorText.includes(pattern));

    if (hasAuthError) {
      const error = new Error(`API Auth Failure detected in response body (${provider}): ${JSON.stringify(errorData)}`);
      (error as any).statusCode = response.status; // Include original status code
      (error as any).detectedInBody = true;
      throw error;
    }

    return { kind: 'failed', cooldown: true };
  }

  traceLog('[UsageMonitor:API_FETCH] API response received successfully:', {
    provider,
    status: response.status,
    contentType: response.headers.get('content-type')
  });

  const rawData = await response.json();

  traceLog('[UsageMonitor:PROVIDER] Raw response from ' + provider + ':', JSON.stringify(rawData, null, 2));

  return { kind: 'ok', data: rawData, fetchedAt: new Date() };
}

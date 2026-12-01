import type { ClaudeUsageSnapshot } from '../../shared/types/agent';

// =============================================================================
// Constants
// =============================================================================

const SESSION_WINDOW_SECONDS = 5 * 60 * 60;
const WEEKLY_WINDOW_SECONDS = 7 * 24 * 60 * 60;

// =============================================================================
// Types
// =============================================================================

export interface CodexRateWindow {
  used_percent: number;
  limit_window_seconds?: number;
  reset_at?: number; // Unix timestamp in seconds
}

export interface CodexUsageResponse {
  email?: string;
  rate_limit?: {
    primary_window?: CodexRateWindow | null;
    secondary_window?: CodexRateWindow | null;
  } | null;
}

// =============================================================================
// Response Normalization
// =============================================================================

function formatResetTimestamp(seconds: number | undefined): string | undefined {
  if (typeof seconds !== 'number' || seconds <= 0) return undefined;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export function normalizeCodexResponse(
  data: CodexUsageResponse | null | undefined,
  profileId: string,
  profileName: string,
  profileEmail?: string,
): ClaudeUsageSnapshot | null {
  const primary = data?.rate_limit?.primary_window;
  const secondary = data?.rate_limit?.secondary_window;
  // Weekly-only plans return the weekly window in the primary slot.
  const primaryIsWeekly = primary?.limit_window_seconds === WEEKLY_WINDOW_SECONDS;
  const session = secondary?.limit_window_seconds === SESSION_WINDOW_SECONDS
    ? secondary
    : primaryIsWeekly ? undefined : primary;
  const weekly = primaryIsWeekly ? primary : secondary === session ? undefined : secondary;
  const sessionUsed = session?.used_percent;
  const weeklyUsed = weekly?.used_percent;
  const hasSession = typeof sessionUsed === 'number' && Number.isFinite(sessionUsed);
  const hasWeekly = typeof weeklyUsed === 'number' && Number.isFinite(weeklyUsed);
  if (!hasSession && !hasWeekly) return null;

  const sessionPercent = hasSession ? Math.min(100, Math.max(0, sessionUsed)) : 0;
  const weeklyPercent = hasWeekly ? Math.min(100, Math.max(0, weeklyUsed)) : 0;

  // Determine which limit is more constraining
  const limitType: 'session' | 'weekly' | undefined =
    sessionPercent >= 95 ? 'session' : weeklyPercent >= 95 ? 'weekly' : undefined;

  // Use email from the API response if available
  const resolvedEmail = profileEmail ?? (typeof data?.email === 'string' ? data.email : undefined);

  return {
    profileId,
    profileName,
    profileEmail: resolvedEmail,
    sessionPercent,
    weeklyPercent,
    sessionResetTimestamp: hasSession ? formatResetTimestamp(session?.reset_at) : undefined,
    weeklyResetTimestamp: hasWeekly ? formatResetTimestamp(weekly?.reset_at) : undefined,
    fetchedAt: new Date(),
    limitType,
    needsReauthentication: false,
  };
}

// =============================================================================
// JWT Utilities
// =============================================================================

/**
 * Extract account ID from a Codex JWT access token.
 *
 * The account ID is normally in OpenAI's namespaced auth claim. Keep support
 * for older tokens with a top-level account ID.
 */
export function getCodexAccountId(accessToken: string): string | undefined {
  try {
    // JWT is three base64url-encoded parts separated by dots
    const parts = accessToken.split('.');
    if (parts.length !== 3) return undefined;

    // Decode the payload (second part)
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as Record<
      string,
      unknown
    >;

    const auth = payload['https://api.openai.com/auth'] as { chatgpt_account_id?: unknown } | undefined;
    const id = auth?.chatgpt_account_id ?? payload.chatgpt_account_id ?? payload.account_id;
    return typeof id === 'string' ? id : undefined;
  } catch {
    // JWT decode failed — non-critical
    return undefined;
  }
}

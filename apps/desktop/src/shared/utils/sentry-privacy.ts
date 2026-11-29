/**
 * Shared Sentry Privacy Utilities
 *
 * Both processes use this module to drop request payloads and scrub secrets
 * from outbound error reports and breadcrumbs. Stack locations stay useful
 * for debugging without exposing usernames in local paths.
 */

interface SentryFrame {
  filename?: string;
  abs_path?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
  module?: string;
  function?: string;
  vars?: unknown;
  pre_context?: string[];
  context_line?: string;
  post_context?: string[];
}

interface SentryException {
  type?: string;
  value?: string;
  mechanism?: { type?: string; handled?: boolean; data?: unknown };
  stacktrace?: { frames?: SentryFrame[] };
}

interface SentryRequest {
  method?: string;
  url?: string;
  headers?: Record<string, unknown>;
  data?: unknown;
  cookies?: unknown;
  query_string?: unknown;
  env?: unknown;
  [key: string]: unknown;
}

export interface SentryBreadcrumbLike {
  category?: string;
  type?: string;
  level?: string;
  timestamp?: number;
  message?: string;
  data?: unknown;
  [key: string]: unknown;
}

// A structural type shared by both processes without importing either SDK.
export interface SentryErrorEvent {
  exception?: { values?: SentryException[] };
  breadcrumbs?: SentryBreadcrumbLike[];
  message?: string;
  logentry?: { message?: string; params?: unknown };
  tags?: Record<string, unknown>;
  contexts?: Record<string, unknown>;
  extra?: unknown;
  user?: Record<string, unknown>;
  request?: SentryRequest;
}

/**
 * Mask user-specific paths for privacy
 *
 * Replaces usernames in common OS path patterns:
 * - macOS: /Users/username/... becomes /Users/.../
 * - Windows: C:\Users\username\... becomes C:\Users\...\
 * - Linux: /home/username/... becomes /home/.../
 *
 * Note: Project paths remain visible for debugging purposes.
 * This is intentional - we need to know which file caused the error.
 */
export function maskUserPaths(text: string): string {
  if (!text) return text;

  // macOS: /Users/username/... or /Users/username (at end of string)
  // Uses lookahead to match with or without trailing slash
  text = text.replace(/\/Users\/[^/]+(?=\/|$)/g, '/Users/***');

  // Windows: C:\Users\username\... or C:\Users\username (at end of string)
  // Uses lookahead to match with or without trailing backslash
  text = text.replace(/[A-Z]:\\Users\\[^\\]+(?=\\|$)/gi, (match: string) => {
    const drive = match[0];
    return `${drive}:\\Users\\***`;
  });

  // Linux: /home/username/... or /home/username (at end of string)
  // Uses lookahead to match with or without trailing slash
  text = text.replace(/\/home\/[^/]+(?=\/|$)/g, '/home/***');

  return text;
}

/**
 * Sanitize text for safe inclusion in Sentry reports.
 * Masks user paths and redacts potential secrets (tokens, keys, credentials).
 */
export function sanitizeForSentry(text: string): string {
  if (!text) return text;

  text = maskUserPaths(text);

  // Redact common secret patterns (API keys, tokens, auth headers)
  // Bearer/token auth
  text = text.replace(/\b(Bearer|token|Token)\s+[A-Za-z0-9\-_.]+/gi, '$1 [REDACTED]');
  // API keys / secrets in key=value or key: value format
  text = text.replace(
    /\b(api[_-]?key|api[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|secret[_-]?key|password|credential|private[_-]?key|webhook[_-]?secret|token|id[_-]?token|client[_-]?secret|passwd|session[_-]?(?:id|token))[=:]\s*\S+/gi,
    '$1=[REDACTED]'
  );
  // Webhook signature / timestamp headers (X-Aperant-Signature: sha256=<hex>)
  text = text.replace(
    /\b(x-aperant-(?:signature|timestamp))\s*[=:]\s*\S+/gi,
    '$1: [REDACTED]'
  );
  // Anthropic API key format
  text = text.replace(/\bsk-ant-[A-Za-z0-9\-_]{20,}/g, '[REDACTED_KEY]');

  // Credential header lines, Basic authentication, and secrets in URLs
  text = text.replace(
    /\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token)\s*[:=]\s*[^\r\n]+/gi,
    '$1: [REDACTED]'
  );
  text = text.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]');
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi, '$1[REDACTED]@');
  text = text.replace(
    /([?&;](?:token|access_token|refresh_token|id_token|auth|key|api_key|apikey|secret|client_secret|password|sig|signature|code|session)=)[^&#\s]+/gi,
    '$1[REDACTED]'
  );
  // The underscore in GitHub tokens breaks the generic token match.
  text = text.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[REDACTED_TOKEN]');
  // Generic long hex/base64 tokens (40+ chars, likely secrets)
  text = text.replace(/\b[A-Za-z0-9+/]{40,}={0,2}\b/g, '[REDACTED_TOKEN]');

  return text;
}

const SENSITIVE_KEYS = new Set([
  'secret', 'webhooksecret', 'xaperantsignature', 'xaperanttimestamp', 'authorization',
  'proxyauthorization', 'cookie', 'cookies', 'setcookie', 'xapikey', 'apikey', 'xauthtoken',
  'token', 'accesstoken', 'refreshtoken', 'authtoken', 'idtoken', 'password', 'passwd', 'pwd',
  'credential', 'credentials', 'privatekey', 'clientsecret', 'session', 'sessionid',
  'sessiontoken', 'sessionkey', 'accesskey', 'secretkey', 'signature', 'bearer',
]);
const SENSITIVE_KEY_SUFFIX = /(?:token|secret|password|apikey|privatekey|accesskey|credentials?)$/;

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_. ]/g, '');
  return SENSITIVE_KEYS.has(normalized) || SENSITIVE_KEY_SUFFIX.test(normalized);
}

export const MAX_DEPTH = 8;
export const MAX_KEYS = 100;
export const MAX_ARRAY_LENGTH = 100;
export const MAX_STRING_LENGTH = 2048;

const REDACTED = '[REDACTED]';
const UNSERIALIZABLE = '[Unserializable]';
const TRUNCATION_MARKER = '…[TRUNCATED]';
const URL_KEYS = new Set(['url', 'from', 'to', 'href', 'uri', 'location', 'referrer', 'referer']);

function truncate(text: string, cap: number): string {
  return text.length <= cap ? text : text.slice(0, cap - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
}

/** Strip URL details without parsing or normalizing the rest of the URL. */
export function sanitizeUrl(url: string): string {
  const suffix = url.search(/[?#]/);
  const base = suffix === -1 ? url : url.slice(0, suffix);
  return maskUserPaths(base.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1'));
}

function scrubText(text: string, keyHint?: string): string {
  const value = keyHint && URL_KEYS.has(keyHint.toLowerCase()) ? sanitizeUrl(text) : text;
  return truncate(sanitizeForSentry(value), MAX_STRING_LENGTH);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function scrubValue(value: unknown, depth = 0, seen = new WeakSet<object>(), keyHint?: string): unknown {
  try {
    if (depth > MAX_DEPTH) return '[MaxDepth]';
    if (value === null || value === undefined || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
    if (typeof value === 'bigint') return String(value);
    if (typeof value === 'string') return scrubText(value, keyHint);
    if (typeof value !== 'object') return UNSERIALIZABLE;

    if (value instanceof Date) {
      return Number.isNaN(Date.prototype.getTime.call(value))
        ? '[Invalid Date]'
        : Date.prototype.toISOString.call(value);
    }
    if (value instanceof Error) return scrubText(`${value.name}: ${value.message}`, keyHint);
    if (seen.has(value)) return '[Circular]';

    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const length = value.length;
        const kept = length > MAX_ARRAY_LENGTH ? MAX_ARRAY_LENGTH - 1 : length;
        const result: unknown[] = [];
        for (let i = 0; i < kept; i++) {
          result.push(scrubValue(value[i], depth + 1, seen));
        }
        if (length > kept) result.push(`[…${length - kept} more items]`);
        return result;
      }
      if (!isPlainObject(value)) return UNSERIALIZABLE;

      const keys = Object.keys(value);
      const truncated = keys.length > MAX_KEYS;
      // Reserve the marker key, even if it was present in the original object.
      const kept = truncated ? keys.filter(key => key !== '__truncated').slice(0, MAX_KEYS - 1) : keys;
      const entries = kept.map(key => [
        key,
        isSensitiveKey(key) ? REDACTED : scrubValue(value[key], depth + 1, seen, key),
      ]);
      if (truncated) entries.push(['__truncated', keys.length - kept.length]);
      return Object.fromEntries(entries);
    } finally {
      // Only ancestors count as cycles. Sibling references can be scrubbed independently.
      seen.delete(value);
    }
  } catch {
    return UNSERIALIZABLE;
  }
}

const ALLOWED_REQUEST_HEADERS = new Set([
  'accept', 'accept-language', 'content-type', 'content-length', 'user-agent',
]);

function scrubRequest(request: SentryRequest): SentryRequest {
  const result: SentryRequest = {};
  if (typeof request.method === 'string') {
    result.method = truncate(sanitizeForSentry(request.method), 16);
  }
  if (typeof request.url === 'string') result.url = scrubText(request.url, 'url');
  if (request.headers && typeof request.headers === 'object') {
    const headers: Record<string, string> = {};
    for (const key of Object.keys(request.headers)) {
      if (!ALLOWED_REQUEST_HEADERS.has(key.toLowerCase())) continue;
      const value = request.headers[key];
      if (typeof value === 'string') headers[key] = scrubText(value);
    }
    result.headers = headers;
  }
  return result;
}

function scrubFrame(frame: SentryFrame): SentryFrame {
  const result: SentryFrame = {};
  for (const key of ['filename', 'abs_path'] as const) {
    const value = frame[key];
    // Don't mistake a minified bundle's filename hash for a secret.
    if (typeof value === 'string') result[key] = truncate(maskUserPaths(value), MAX_STRING_LENGTH);
  }
  for (const key of ['module', 'function'] as const) {
    const value = frame[key];
    if (typeof value === 'string') result[key] = scrubText(value);
  }
  if (typeof frame.lineno === 'number') result.lineno = frame.lineno;
  if (typeof frame.colno === 'number') result.colno = frame.colno;
  if (typeof frame.in_app === 'boolean') result.in_app = frame.in_app;
  return result;
}

function scrubException(exception: SentryException): SentryException {
  const result: SentryException = {};
  if (typeof exception.type === 'string') {
    result.type = truncate(maskUserPaths(exception.type), MAX_STRING_LENGTH);
  }
  if (typeof exception.value === 'string') result.value = scrubText(exception.value);
  if (exception.mechanism) {
    const { type, handled, data } = exception.mechanism;
    const mechanism: NonNullable<SentryException['mechanism']> = {};
    if (typeof type === 'string') mechanism.type = scrubText(type);
    if (typeof handled === 'boolean') mechanism.handled = handled;
    if (data !== undefined) mechanism.data = scrubValue(data);
    result.mechanism = mechanism;
  }
  if (exception.stacktrace?.frames) {
    result.stacktrace = { frames: exception.stacktrace.frames.map(scrubFrame) };
  }
  return result;
}

/** Scrub a breadcrumb in place so it can be processed at either SDK hook. */
export function processBreadcrumb(b: unknown): SentryBreadcrumbLike | null {
  try {
    if (!b || typeof b !== 'object' || !isPlainObject(b)) return null;
    for (const key of Object.keys(b)) {
      switch (key) {
        case 'category':
        case 'type':
        case 'level':
        case 'message': {
          const value = b[key];
          if (typeof value === 'string') b[key] = scrubText(value);
          else delete b[key];
          break;
        }
        case 'timestamp':
          if (typeof b[key] !== 'number') delete b[key];
          break;
        case 'data':
          b[key] = scrubValue(b[key]);
          break;
        default:
          delete b[key];
      }
    }
    return b;
  } catch {
    return null;
  }
}

function scrubTags(tags: Record<string, unknown>): Record<string, unknown> {
  const entries: [string, string | number | boolean][] = [];
  for (const key of Object.keys(tags)) {
    if (isSensitiveKey(key)) {
      entries.push([key, REDACTED]);
      continue;
    }
    const value = tags[key];
    if (typeof value === 'string') entries.push([key, truncate(sanitizeForSentry(value), 200)]);
    else if (typeof value === 'number' || typeof value === 'boolean') entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

function scrubContexts(contexts: Record<string, unknown>): Record<string, unknown> {
  try {
    if (!isPlainObject(contexts)) return {};
    return Object.fromEntries(Object.keys(contexts).map(key => {
      try {
        return [key, isSensitiveKey(key) ? REDACTED : scrubValue(contexts[key], 0, undefined, key)];
      } catch {
        return [key, UNSERIALIZABLE];
      }
    }));
  } catch {
    return {};
  }
}

// zeenha fork: allowlist diagnostics and scrub credentials at the outbound boundary (CWE-532).
export function processEvent<T extends SentryErrorEvent>(event: T): T {
  if (event.exception?.values) {
    event.exception = { values: event.exception.values.map(scrubException) };
  }
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map(processBreadcrumb).filter(b => b !== null);
  }
  if (typeof event.message === 'string') event.message = scrubText(event.message);
  else delete event.message;
  if (event.logentry) {
    const { message, params } = event.logentry;
    event.logentry = {};
    if (typeof message === 'string') event.logentry.message = scrubText(message);
    if (params !== undefined) event.logentry.params = scrubValue(params);
  }
  if (event.tags) event.tags = scrubTags(event.tags);
  if (event.contexts) event.contexts = scrubContexts(event.contexts);
  if (event.extra !== undefined) event.extra = scrubValue(event.extra);
  if (event.user) event.user = {};
  if (event.request) event.request = scrubRequest(event.request);
  return event;
}

/**
 * Production trace sample rate
 * 10% of transactions are sampled for performance monitoring
 */
export const PRODUCTION_TRACE_SAMPLE_RATE = 0.1;

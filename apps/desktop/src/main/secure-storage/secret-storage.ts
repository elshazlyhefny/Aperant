/**
 * zeenha fork: protect persisted provider keys, Claude profile OAuth tokens,
 * and project webhook signing keys with Electron safeStorage. This module
 * never falls back to plaintext and is the only approved write path for
 * credentials Aperant persists.
 */
import { safeStorage } from 'electron';
import { unwrapEnvelope, wrapEnvelope } from '../../shared/utils/secret-envelope';
import { isLinux } from '../platform';

type UnavailableReason = 'no-safe-storage' | 'encryption-unavailable' | 'insecure-linux-backend';
type SecureStorageBackend =
  | { available: true; storage: typeof safeStorage }
  | { available: false; reason: UnavailableReason; cause?: unknown };

export const LEGACY_SAFE_STORAGE_PREFIX = 'enc:';

const MAX_CACHED_SECRETS = 64;
const decryptedSecrets = new Map<string, string>();

export class SecureStorageUnavailableError extends Error {
  readonly code = 'SECURE_STORAGE_UNAVAILABLE';

  constructor(cause?: unknown) {
    super('Secure storage is unavailable', { cause });
    this.name = 'SecureStorageUnavailableError';
  }
}

function checkBackend(): SecureStorageBackend {
  let storage: typeof safeStorage;
  try {
    // Vitest mocks that omit the named export can throw on access.
    storage = safeStorage;
  } catch (cause) {
    return { available: false, reason: 'no-safe-storage', cause };
  }
  if (!storage) return { available: false, reason: 'no-safe-storage' };

  try {
    if (!storage.isEncryptionAvailable()) {
      return { available: false, reason: 'encryption-unavailable' };
    }
    if (isLinux()) {
      const backend = storage.getSelectedStorageBackend();
      if (!backend || backend === 'basic_text' || backend === 'unknown') {
        return { available: false, reason: 'insecure-linux-backend' };
      }
    }
    return { available: true, storage };
  } catch (cause) {
    return { available: false, reason: 'encryption-unavailable', cause };
  }
}

export function getSecureStorageStatus(): { available: boolean; reason?: UnavailableReason } {
  const backend = checkBackend();
  return backend.available ? { available: true } : { available: false, reason: backend.reason };
}

export function isSecureStorageAvailable(): boolean {
  return getSecureStorageStatus().available;
}

export function encryptSecret(plaintext: string): string {
  const backend = checkBackend();
  if (!backend.available) throw new SecureStorageUnavailableError(backend.cause);

  try {
    return wrapEnvelope(backend.storage.encryptString(plaintext).toString('base64'));
  } catch (cause) {
    throw new SecureStorageUnavailableError(cause);
  }
}

export function decryptSecret(envelope: string): string | null {
  try {
    const payload = unwrapEnvelope(envelope);
    if (payload === null) {
      console.warn('[SecretStorage] Invalid secret envelope');
      return null;
    }

    const backend = checkBackend();
    if (!backend.available) {
      console.warn('[SecretStorage] Cannot decrypt: secure storage is unavailable');
      return null;
    }

    const cached = decryptedSecrets.get(envelope);
    if (cached !== undefined) return cached;

    const plaintext = backend.storage.decryptString(Buffer.from(payload, 'base64'));
    if (decryptedSecrets.size >= MAX_CACHED_SECRETS) {
      const oldest = decryptedSecrets.keys().next().value;
      if (oldest !== undefined) decryptedSecrets.delete(oldest);
    }
    decryptedSecrets.set(envelope, plaintext);
    return plaintext;
  } catch {
    // Do not include the envelope or backend error in logs.
    console.warn('[SecretStorage] Failed to decrypt secret');
    return null;
  }
}

export function isLegacySafeStorageValue(value: string): boolean {
  return value.startsWith(LEGACY_SAFE_STORAGE_PREFIX);
}

export function decryptLegacySafeStorageValue(stored: string): string | null {
  if (!isLegacySafeStorageValue(stored)) return null;

  try {
    // The legacy writer never checked the Linux backend. Even with a keyring
    // selected now, an 'enc:' value could have been written using basic_text.
    if (isLinux()) {
      console.warn('[SecretStorage] Cannot verify legacy secret storage on Linux');
      return null;
    }

    const backend = checkBackend();
    if (!backend.available) {
      console.warn('[SecretStorage] Cannot decrypt: secure storage is unavailable');
      return null;
    }

    const payload = stored.slice(LEGACY_SAFE_STORAGE_PREFIX.length);
    const ciphertext = Buffer.from(payload, 'base64');
    // Node accepts malformed base64, but the legacy writer emitted canonical base64.
    if (ciphertext.length === 0 || ciphertext.toString('base64') !== payload) {
      console.warn('[SecretStorage] Invalid legacy secret payload');
      return null;
    }

    return backend.storage.decryptString(ciphertext);
  } catch {
    console.warn('[SecretStorage] Failed to decrypt legacy secret');
    return null;
  }
}

/** Clear cached plaintext between tests. */
export function clearSecretCacheForTests(): void {
  decryptedSecrets.clear();
}

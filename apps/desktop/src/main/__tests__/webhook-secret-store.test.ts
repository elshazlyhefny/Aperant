import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashWebhookUrl } from '../project-webhook-approval';
import { clearSecretCacheForTests } from '../secure-storage/secret-storage';
import {
  createProjectWebhookSecret,
  getProjectWebhookSigningRecord,
  removeProjectWebhookSigning,
  setProjectWebhookUnsigned
} from '../webhook-secret-store';

const { state, storage, transform, isLinux, isMacOS, isWindows } = vi.hoisted(() => {
  // A reversible fake for testing safeStorage integration, not a real cipher.
  const transform = (bytes: Buffer) => Buffer.from(bytes.map(byte => byte ^ 0xff));
  const storage = {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((value: string) => transform(Buffer.from(value, 'utf8'))),
    decryptString: vi.fn((value: Buffer) => transform(value).toString('utf8'))
  };
  return {
    state: { dir: '', currentStorage: storage as typeof storage | undefined },
    storage,
    transform,
    isLinux: vi.fn(() => true),
    isMacOS: vi.fn(() => false),
    isWindows: vi.fn(() => false)
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => state.dir },
  get safeStorage() {
    return state.currentStorage;
  }
}));
vi.mock('../platform', async (importOriginal) => ({
  ...await importOriginal<typeof import('../platform')>(),
  isLinux,
  isMacOS,
  isWindows
}));

const STORE_NAME = 'webhook-signing-secrets.json';
const PROJECT = resolve('project');
const URL_HASH = hashWebhookUrl('https://example.test/hooks/one');
const OTHER_HASH = hashWebhookUrl('https://example.test/hooks/two');
const TEST_SECRET = ['test', '-webhook', '-signing-key'].join('');
const RECORD_METADATA = { urlHash: URL_HASH, createdAt: '2026-01-01T00:00:00.000Z' };
const LEGACY_RECORD = { ...RECORD_METADATA, mode: 'signed', secret: `enc:${fakePayload(TEST_SECRET)}` };

function storePath(): string {
  return join(state.dir, STORE_NAME);
}

function fakePayload(plaintext: string): string {
  return transform(Buffer.from(plaintext, 'utf8')).toString('base64');
}

function seedRecord(record: object): Buffer {
  writeFileSync(storePath(), JSON.stringify({ version: 1, projects: { [PROJECT]: record } }));
  return readFileSync(storePath());
}

beforeEach(() => {
  vi.resetAllMocks();
  clearSecretCacheForTests();
  state.dir = mkdtempSync(join(tmpdir(), 'webhook-secret-store-'));
  state.currentStorage = storage;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  rmSync(state.dir, { recursive: true, force: true });
});

describe('webhook-secret-store', () => {
  it('returns no record when the store is missing', () => {
    expect(getProjectWebhookSigningRecord(PROJECT)).toBeNull();
  });

  it('round-trips an OS-backed key without writing the plaintext or leaving a temp file', async () => {
    const secret = createProjectWebhookSecret(PROJECT, URL_HASH);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const record = getProjectWebhookSigningRecord(PROJECT);
    expect(record).toEqual({ urlHash: URL_HASH, mode: 'signed', secret, createdAt: expect.any(String) });
    expect(new Date(record?.createdAt ?? '').toISOString()).toBe(record?.createdAt);
    const raw = readFileSync(storePath(), 'utf-8');
    expect(raw).not.toContain(secret);
    expect(JSON.parse(raw)).toEqual({
      version: 1,
      projects: {
        [PROJECT]: { ...record, secret: `aperant-secret:v1:${fakePayload(secret)}` }
      }
    });
    expect(readdirSync(state.dir)).toEqual([STORE_NAME]);
    const platform = await vi.importActual<typeof import('../platform')>('../platform');
    if (!platform.isWindows()) expect(statSync(storePath()).mode & 0o777).toBe(0o600);
  });

  it('rotates the stored key and binds it to the supplied URL hash', () => {
    const original = createProjectWebhookSecret(PROJECT, URL_HASH);
    const rotated = createProjectWebhookSecret(PROJECT, URL_HASH);
    expect(rotated).not.toBe(original);
    expect(getProjectWebhookSigningRecord(PROJECT)?.secret).toBe(rotated);
    const newDestination = createProjectWebhookSecret(PROJECT, OTHER_HASH);
    expect(newDestination).not.toBe(rotated);
    expect(getProjectWebhookSigningRecord(PROJECT)).toMatchObject({ urlHash: OTHER_HASH, secret: newDestination });
  });

  it('discards the key when switching to unsigned and supports removing the record', () => {
    createProjectWebhookSecret(PROJECT, URL_HASH);
    setProjectWebhookUnsigned(PROJECT, URL_HASH);
    expect(getProjectWebhookSigningRecord(PROJECT)).toMatchObject({ urlHash: URL_HASH, mode: 'unsigned', secret: '' });
    expect(JSON.parse(readFileSync(storePath(), 'utf-8')).projects[PROJECT]).not.toHaveProperty('secret');
    removeProjectWebhookSigning(PROJECT);
    expect(getProjectWebhookSigningRecord(PROJECT)).toBeNull();
  });

  it('returns no record for corrupt JSON and recovers on write', () => {
    writeFileSync(storePath(), '{not json');
    expect(getProjectWebhookSigningRecord(PROJECT)).toBeNull();
    const secret = createProjectWebhookSecret(PROJECT, URL_HASH);
    expect(getProjectWebhookSigningRecord(PROJECT)?.secret).toBe(secret);
  });

  it('drops malformed entries without discarding a valid record', () => {
    const valid = { urlHash: URL_HASH, mode: 'unsigned', createdAt: new Date().toISOString() };
    const invalid = [
      null,
      { ...valid, urlHash: 'invalid hash' },
      { ...valid, mode: 'invalid mode' },
      { ...valid, createdAt: 0 },
      { ...valid, mode: 'signed' },
      { ...valid, mode: 'signed', secret: 42 }
    ];
    const projects = { [PROJECT]: valid, ...Object.fromEntries(invalid.map((entry, i) => [resolve(`bad${i}`), entry])) };
    writeFileSync(storePath(), JSON.stringify({ version: 1, projects }));
    for (let i = 0; i < invalid.length; i++) {
      expect(getProjectWebhookSigningRecord(resolve(`bad${i}`))).toBeNull();
    }
    expect(getProjectWebhookSigningRecord(PROJECT)).toEqual({ ...valid, secret: '' });
    setProjectWebhookUnsigned(PROJECT, URL_HASH);
    expect(Object.keys(JSON.parse(readFileSync(storePath(), 'utf-8')).projects)).toEqual([PROJECT]);
  });

  it('normalises paths and isolates projects', () => {
    const secret = createProjectWebhookSecret(`parent/../project/`, URL_HASH);
    const other = resolve('other');
    setProjectWebhookUnsigned(other, OTHER_HASH);
    expect(getProjectWebhookSigningRecord(PROJECT)?.secret).toBe(secret);
    expect(getProjectWebhookSigningRecord(other)).toMatchObject({ urlHash: OTHER_HASH, secret: '' });
    removeProjectWebhookSigning('parent/../project/');
    expect(getProjectWebhookSigningRecord(PROJECT)).toBeNull();
    expect(getProjectWebhookSigningRecord(other)?.mode).toBe('unsigned');
  });

  it('retains the signed record with no usable secret when decryption throws', () => {
    const secret = createProjectWebhookSecret(PROJECT, URL_HASH);
    const before = readFileSync(storePath());
    storage.decryptString.mockImplementationOnce(() => {
      throw new Error(`${secret} ${before.toString('utf8')}`);
    });
    expect(getProjectWebhookSigningRecord(PROJECT)).toMatchObject({ urlHash: URL_HASH, mode: 'signed', secret: '' });
    expect(readFileSync(storePath())).toEqual(before);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[SecretStorage] Failed to decrypt secret');
  });

  it.each([
    ['missing safeStorage', () => { state.currentStorage = undefined; }],
    ['encryption unavailable', () => { storage.isEncryptionAvailable.mockReturnValue(false); }],
    ['Linux basic_text backend', () => { storage.getSelectedStorageBackend.mockReturnValue('basic_text'); }],
    ['Linux unknown backend', () => { storage.getSelectedStorageBackend.mockReturnValue('unknown'); }],
    ['encryption failure', () => {
      storage.encryptString.mockImplementationOnce((plaintext) => { throw new Error(plaintext); });
    }]
  ] as const)('preserves the existing file when creating a key fails: %s', (_name, failStorage) => {
    createProjectWebhookSecret(PROJECT, URL_HASH);
    const before = readFileSync(storePath());
    failStorage();

    expect(() => createProjectWebhookSecret(PROJECT, OTHER_HASH)).toThrow(
      expect.objectContaining({ code: 'SECURE_STORAGE_UNAVAILABLE' })
    );
    expect(readFileSync(storePath())).toEqual(before);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('retains the signed record with no usable secret when storage is unavailable', () => {
    createProjectWebhookSecret(PROJECT, URL_HASH);
    storage.isEncryptionAvailable.mockReturnValue(false);

    expect(getProjectWebhookSigningRecord(PROJECT)).toMatchObject({ urlHash: URL_HASH, mode: 'signed', secret: '' });
    expect(storage.decryptString).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[SecretStorage] Cannot decrypt: secure storage is unavailable');
  });

  it('preserves a malformed envelope across unrelated writes without using it as a key', () => {
    const record = { ...RECORD_METADATA, mode: 'signed', secret: 'aperant-secret:v1:invalid!' };
    seedRecord(record);
    setProjectWebhookUnsigned(resolve('other'), OTHER_HASH);

    expect(JSON.parse(readFileSync(storePath(), 'utf8')).projects[PROJECT]).toEqual(record);
    expect(getProjectWebhookSigningRecord(PROJECT)).toEqual({ ...record, secret: '' });
    expect(storage.decryptString).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[SecretStorage] Invalid secret envelope');
  });

  it('does not accept a plaintext value from a signed record as a key', () => {
    const record = { ...RECORD_METADATA, mode: 'signed', secret: TEST_SECRET };
    seedRecord(record);

    expect(getProjectWebhookSigningRecord(PROJECT)).toEqual({ ...record, secret: '' });
    expect(storage.decryptString).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('keeps a legacy Linux key unreadable and unchanged even with a keyring available', () => {
    const before = seedRecord(LEGACY_RECORD);

    expect(getProjectWebhookSigningRecord(PROJECT)).toEqual({ ...LEGACY_RECORD, secret: '' });
    expect(readFileSync(storePath())).toEqual(before);
    expect(storage.decryptString).not.toHaveBeenCalled();
    expect(storage.encryptString).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[SecretStorage] Cannot verify legacy secret storage on Linux');
  });

  it.each([['macOS', isMacOS], ['Windows', isWindows]] as const)('migrates a readable legacy key on %s', (_os, isOS) => {
    isLinux.mockReturnValue(false);
    isOS.mockReturnValue(true);
    seedRecord(LEGACY_RECORD);

    expect(getProjectWebhookSigningRecord('parent/../project/')).toEqual({ ...LEGACY_RECORD, secret: TEST_SECRET });
    const raw = readFileSync(storePath(), 'utf8');
    expect(raw).not.toContain(TEST_SECRET);
    expect(JSON.parse(raw).projects[PROJECT]).toEqual({
      ...LEGACY_RECORD,
      secret: `aperant-secret:v1:${fakePayload(TEST_SECRET)}`
    });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('returns the readable legacy key without altering the record when re-encryption fails', () => {
    isLinux.mockReturnValue(false);
    isMacOS.mockReturnValue(true);
    const before = seedRecord(LEGACY_RECORD);
    storage.encryptString.mockImplementationOnce(() => {
      throw new Error(`${TEST_SECRET} ${LEGACY_RECORD.secret}`);
    });

    expect(getProjectWebhookSigningRecord(PROJECT)).toEqual({ ...LEGACY_RECORD, secret: TEST_SECRET });
    expect(readFileSync(storePath())).toEqual(before);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[WebhookSecretStore] Failed to migrate legacy signing key');
  });

  it.each([
    ['URL changed', { ...LEGACY_RECORD, urlHash: OTHER_HASH }],
    ['key rotated', { ...LEGACY_RECORD, secret: `aperant-secret:v1:${fakePayload(['new', '-test-key'].join(''))}` }],
    ['switched to unsigned', { ...RECORD_METADATA, mode: 'unsigned' }]
  ] as const)('does not overwrite a signing record changed during migration: %s', (_name, replacement) => {
    isLinux.mockReturnValue(false);
    isMacOS.mockReturnValue(true);
    seedRecord(LEGACY_RECORD);
    storage.encryptString.mockImplementationOnce((plaintext) => {
      seedRecord(replacement);
      return transform(Buffer.from(plaintext, 'utf8'));
    });

    expect(getProjectWebhookSigningRecord(PROJECT)).toEqual({ ...LEGACY_RECORD, secret: TEST_SECRET });
    expect(JSON.parse(readFileSync(storePath(), 'utf8')).projects[PROJECT]).toEqual(replacement);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[WebhookSecretStore] Skipped legacy signing key migration: record changed');
  });
});

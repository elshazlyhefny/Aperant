import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSecretEnvelope, wrapEnvelope } from '../../shared/utils/secret-envelope';
import { ClaudeProfileManager } from '../claude-profile-manager';
import { isWindows } from '../platform';
import { clearSecretCacheForTests } from '../secure-storage/secret-storage';

const { electron, storage, isLinux } = vi.hoisted(() => {
  // A reversible fake for testing the wrapper, not a real cipher.
  const transform = (bytes: Buffer) => Buffer.from(bytes.map(byte => byte ^ 0xff));
  const storage = {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((value: string) => transform(Buffer.from(value, 'utf8'))),
    decryptString: vi.fn((value: Buffer) => transform(value).toString('utf8'))
  };
  return {
    electron: { userData: '', storage: storage as typeof storage | undefined },
    storage,
    isLinux: vi.fn(() => true)
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => electron.userData, isPackaged: false },
  get safeStorage() {
    return electron.storage;
  }
}));
vi.mock('../platform', async (importOriginal) => ({
  ...await importOriginal<typeof import('../platform')>(),
  isLinux
}));
vi.mock('../app-logger', () => ({ appLog: { info: vi.fn() } }));
vi.mock('../claude-profile/credential-utils', () => ({
  normalizeWindowsPath: (path: string) => path,
  getCredentialsFromKeychain: vi.fn(),
  updateProfileSubscriptionMetadata: () => ({ subscriptionTypeUpdated: false, rateLimitTierUpdated: false })
}));

const TOKEN = ['sk-ant-', 'synthetic-profile-token'].join('');
const REPLACEMENT_TOKEN = ['sk-ant-', 'synthetic-replacement-token'].join('');
const LEGACY_ENCRYPTED = `enc:${Buffer.from('legacy fixture').toString('base64')}`;
const PROFILE_ID = 'primary';

let manager: ClaudeProfileManager;
let storePath: string;

beforeEach(async () => {
  vi.resetAllMocks();
  clearSecretCacheForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  electron.storage = storage;
  electron.userData = mkdtempSync(join(tmpdir(), 'claude-profile-token-storage-'));
  storePath = join(electron.userData, 'config', 'claude-profiles.json');
  manager = new ClaudeProfileManager();
  await manager.initialize();
});

afterEach(() => {
  const output = inspect([...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls], { depth: null });
  vi.restoreAllMocks();
  rmSync(electron.userData, { recursive: true, force: true });
  expect(output).not.toContain(TOKEN);
  expect(output).not.toContain(REPLACEMENT_TOKEN);
  expect(output).not.toContain(LEGACY_ENCRYPTED);
});

describe('Claude profile token storage', () => {
  it('stores an envelope on an approved backend and returns plaintext through both getters', () => {
    expect(manager.setProfileToken(PROFILE_ID, TOKEN, 'test@example.com')).toBe(true);

    const profile = manager.getActiveProfile();
    const content = readFileSync(storePath, 'utf8');
    expect(isSecretEnvelope(profile.oauthToken)).toBe(true);
    expect(profile.oauthToken).not.toContain(TOKEN);
    expect(JSON.parse(content).profiles[0].oauthToken).toBe(profile.oauthToken);
    expect(content).not.toContain(TOKEN);
    expect(manager.getProfileToken(PROFILE_ID)).toBe(TOKEN);
    expect(manager.getActiveProfileToken()).toBe(TOKEN);
    expect(profile.tokenCreatedAt).toBeInstanceOf(Date);
    expect(profile.email).toBe('test@example.com');
    expect(profile.rateLimitEvents).toEqual([]);
    if (!isWindows()) expect(statSync(storePath).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['missing safeStorage', () => { electron.storage = undefined; }],
    ['unavailable encryption', () => { storage.isEncryptionAvailable.mockReturnValue(false); }],
    ['Linux basic_text', () => { storage.getSelectedStorageBackend.mockReturnValue('basic_text'); }],
    ['encryptString failure', () => {
      storage.encryptString.mockImplementationOnce(() => { throw new Error(REPLACEMENT_TOKEN); });
    }]
  ])('leaves the profile and store untouched on %s', (_reason, failStorage) => {
    expect(manager.setProfileToken(PROFILE_ID, TOKEN, 'old@example.com')).toBe(true);
    const profile = manager.getActiveProfile();
    profile.rateLimitEvents = [{
      type: 'session',
      hitAt: new Date('2024-01-01T00:00:00Z'),
      resetAt: new Date('2024-01-01T01:00:00Z'),
      resetTimeString: '01:00'
    }];
    const before = structuredClone(profile);
    const diskBefore = readFileSync(storePath, 'utf8');

    failStorage();
    expect(() => manager.setProfileToken(PROFILE_ID, REPLACEMENT_TOKEN, 'new@example.com'))
      .toThrow(expect.objectContaining({ name: 'SecureStorageUnavailableError', code: 'SECURE_STORAGE_UNAVAILABLE' }));

    expect(manager.getActiveProfile()).toEqual(before);
    const diskAfter = readFileSync(storePath, 'utf8');
    expect(diskAfter).toBe(diskBefore);
    expect(diskAfter).not.toContain(REPLACEMENT_TOKEN);
  });

  it('returns false for a missing profile without attempting encryption or saving', () => {
    expect(manager.setProfileToken('missing', TOKEN)).toBe(false);
    expect(manager.getProfileToken('missing')).toBeUndefined();
    expect(storage.encryptString).not.toHaveBeenCalled();
    expect(existsSync(storePath)).toBe(false);
  });

  it('returns undefined when the backend throws instead of exposing the stored envelope', () => {
    manager.setProfileToken(PROFILE_ID, TOKEN);
    storage.decryptString.mockImplementation(() => { throw new Error(TOKEN); });

    expect(manager.getActiveProfileToken()).toBeUndefined();
    expect(manager.getProfileToken(PROFILE_ID)).toBeUndefined();
    expect(storage.decryptString).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['legacy ciphertext', LEGACY_ENCRYPTED],
    ['legacy plaintext', TOKEN],
    ['malformed envelope', wrapEnvelope('bad!')],
    ['empty value', '']
  ])('never returns %s as a credential', (_label, stored) => {
    manager.getActiveProfile().oauthToken = stored;
    expect(manager.getActiveProfileToken()).toBeUndefined();
    expect(manager.getProfileToken(PROFILE_ID)).toBeUndefined();
    expect(storage.decryptString).not.toHaveBeenCalled();
  });

  it('purges cached credentials from disk if legacy tokens are found, without needing secure storage', async () => {
    const profile = manager.getActiveProfile();
    writeFileSync(storePath, JSON.stringify({
      version: 3,
      activeProfileId: PROFILE_ID,
      profiles: [TOKEN, LEGACY_ENCRYPTED, wrapEnvelope('YQ==')].map((oauthToken, i) => ({
        ...profile,
        id: i === 0 ? PROFILE_ID : `profile-${i}`,
        oauthToken,
        tokenCreatedAt: new Date()
      }))
    }));
    if (!isWindows()) chmodSync(storePath, 0o644);
    electron.storage = undefined;

    const reloaded = new ClaudeProfileManager();
    await reloaded.initialize();

    expect(reloaded.getActiveProfileToken()).toBeUndefined();
    const content = readFileSync(storePath, 'utf8');
    expect(content).not.toContain(TOKEN);
    expect(content).not.toContain(LEGACY_ENCRYPTED);
    const saved = JSON.parse(content);
    expect(saved).not.toHaveProperty('strippedLegacyTokens');
    expect(saved.activeProfileId).toBe(PROFILE_ID);
    expect(saved.profiles).toHaveLength(3);
    for (const profile of saved.profiles) {
      expect(profile).not.toHaveProperty('oauthToken');
      expect(profile).not.toHaveProperty('tokenCreatedAt');
    }
    if (!isWindows()) expect(statSync(storePath).mode & 0o777).toBe(0o600);
  });

  it('keeps stripping cached OAuth tokens from memory on restart, without a legacy purge for strict-only stores', async () => {
    manager.setProfileToken(PROFILE_ID, TOKEN);
    const before = readFileSync(storePath, 'utf8');

    const reloaded = new ClaudeProfileManager();
    await reloaded.initialize();

    expect(reloaded.getActiveProfile()).not.toHaveProperty('oauthToken');
    expect(reloaded.getActiveProfile()).not.toHaveProperty('tokenCreatedAt');
    expect(readFileSync(storePath, 'utf8')).toBe(before);
  });

  it('does not log raw parser errors for corrupt stores that may contain legacy plaintext', async () => {
    writeFileSync(storePath, `{"oauthToken": ${TOKEN}}`);
    await new ClaudeProfileManager().initialize();
    expect(console.error).toHaveBeenCalledExactlyOnceWith('[ProfileStorage] Error loading profiles');
  });
});

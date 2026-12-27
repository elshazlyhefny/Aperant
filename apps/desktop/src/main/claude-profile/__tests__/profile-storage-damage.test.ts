/**
 * zeenha fork: a full disk once emptied claude-profiles.json, and the next start
 * replaced every account with the default one. Real files, no mocks except for
 * the write that fails.
 */
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeProfile } from '../../../shared/types';
import { isWindows } from '../../platform';
import { loadProfileStore, loadProfileStoreWithStatusAsync, type ProfileStoreData, STORE_VERSION, saveProfileStore } from '../profile-storage';

const disk = vi.hoisted(() => ({ full: false }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  // A full disk: the file is opened and truncated, then the write fails.
  const writeFileSync: typeof actual.writeFileSync = (file, data, options) => {
    if (!disk.full) return actual.writeFileSync(file, data, options);
    actual.writeFileSync(file, '', options);
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  };
  return { ...actual, writeFileSync, default: { ...actual, writeFileSync } };
});

let dir: string;
let store: string;

const data = (...ids: string[]): ProfileStoreData => ({
  version: STORE_VERSION,
  activeProfileId: ids[0],
  profiles: ids.map((id): ClaudeProfile => ({ id, name: id, isDefault: false, configDir: join(dir, id), createdAt: new Date(0) })),
});
const ids = (loaded: ProfileStoreData | null | undefined) => loaded?.profiles.map((p) => p.id);
const load = async () => ids((await loadProfileStoreWithStatusAsync(store))?.data);

beforeEach(() => {
  disk.full = false;
  dir = fs.mkdtempSync(join(tmpdir(), 'profile-storage-'));
  store = join(dir, 'claude-profiles.json');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a damaged Claude profiles file', () => {
  it('keeps the saved accounts when the disk is full during a save', async () => {
    saveProfileStore(store, data('primary', 'work'));
    disk.full = true;
    saveProfileStore(store, data('primary'));
    expect(await load()).toEqual(['primary', 'work']);
    expect(fs.readdirSync(dir).sort()).toEqual(['claude-profiles.json', 'claude-profiles.json.bak']);
  });

  it.each([
    ['empty', ''],
    ['cut short', '{"version":3,"profiles":[{"id":"pri'],
    ['not a store', '{"version":3}'],
  ])('loads the backup when the file is %s', async (_name, content) => {
    saveProfileStore(store, data('primary', 'work'));
    fs.writeFileSync(store, content);
    expect(await load()).toEqual(['primary', 'work']);
    expect(ids(loadProfileStore(store))).toEqual(['primary', 'work']);
  });

  it('keeps the damaged content when there is no backup, even after the next save', async () => {
    const content = '{"version":3,"profiles":[{"id":"work"';
    fs.writeFileSync(store, content);
    expect(await load()).toBeUndefined();
    saveProfileStore(store, data('primary'));
    expect(fs.readFileSync(`${store}.damaged`, 'utf-8')).toBe(content);
    if (!isWindows()) expect(fs.statSync(`${store}.damaged`).mode & 0o777).toBe(0o600);
  });

  it('starts empty when the file was never written or was deleted', async () => {
    expect(await load()).toBeUndefined();
    saveProfileStore(store, data('primary', 'work'));
    fs.rmSync(store);
    expect(await load()).toBeUndefined();
    expect(loadProfileStore(store)).toBeNull();
  });

  it('writes the backup with the same content, private to the user', () => {
    saveProfileStore(store, data('primary', 'work'));
    saveProfileStore(store, data('primary'));
    expect(fs.readFileSync(`${store}.bak`, 'utf-8')).toBe(fs.readFileSync(store, 'utf-8'));
    if (!isWindows()) for (const file of [store, `${store}.bak`]) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

/**
 * Profile Storage Module
 * Handles persistence of profile data to disk
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import type { ClaudeProfile, ClaudeAutoSwitchSettings } from '../../shared/types';
import { isSecretEnvelope } from '../../shared/utils/secret-envelope';
import { writeFileAtomicSync } from '../utils/atomic-file';

/**
 * Directory constants for profile isolation
 */
const DEFAULT_CLAUDE_CONFIG_DIR = join(homedir(), '.claude');
const CLAUDE_PROFILES_DIR = join(homedir(), '.claude-profiles');

export const STORE_VERSION = 3;  // Bumped for encrypted token storage

/**
 * Default auto-switch settings
 */
export const DEFAULT_AUTO_SWITCH_SETTINGS: ClaudeAutoSwitchSettings = {
  enabled: false,
  proactiveSwapEnabled: false,  // Proactive monitoring disabled by default
  sessionThreshold: 95,  // Consider switching at 95% session usage
  weeklyThreshold: 99,   // Consider switching at 99% weekly usage
  autoSwitchOnRateLimit: false,  // Prompt user by default
  autoSwitchOnAuthFailure: false,  // Prompt user by default on auth failures
  usageCheckInterval: 30000  // Check every 30s when enabled (0 = disabled)
};

/**
 * Internal storage format for Claude profiles
 */
export interface ProfileStoreData {
  version: number;
  profiles: ClaudeProfile[];
  activeProfileId: string;
  autoSwitch?: ClaudeAutoSwitchSettings;
  /** Unified priority order for both OAuth and API profiles */
  accountPriorityOrder?: string[];
  /**
   * Profile IDs that were migrated from shared ~/.claude to isolated directories.
   * These profiles need re-authentication since their credentials are in the old location.
   * Cleared after successful re-authentication.
   */
  migratedProfileIds?: string[];
}

interface LoadedProfileStore {
  data: ProfileStoreData;
  strippedLegacyTokens: boolean;
}

/**
 * Check if a profile uses the legacy shared ~/.claude directory
 */
function usesLegacySharedDirectory(profile: ClaudeProfile): boolean {
  if (!profile.configDir) return false;

  // Normalize paths for comparison
  const normalizedConfigDir = profile.configDir.startsWith('~')
    ? join(homedir(), profile.configDir.slice(1))
    : profile.configDir;

  return normalizedConfigDir === DEFAULT_CLAUDE_CONFIG_DIR;
}

/**
 * Migrate a profile from shared ~/.claude to isolated ~/.claude-profiles/{name}
 * Returns the new configDir path
 *
 * Handles directory collisions by appending a counter (e.g., 'work-account-2')
 * when two profile names sanitize to the same value.
 */
function migrateProfileToIsolatedDirectory(profile: ClaudeProfile): string {
  // Generate isolated directory name from profile name
  const baseName = profile.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'primary';

  // Ensure the profiles directory exists
  if (!existsSync(CLAUDE_PROFILES_DIR)) {
    mkdirSync(CLAUDE_PROFILES_DIR, { recursive: true });
  }

  // Check for directory collision and append counter if needed
  let sanitizedName = baseName;
  let counter = 1;
  let isolatedDir = join(CLAUDE_PROFILES_DIR, sanitizedName);

  // Keep incrementing counter until we find an available directory name
  // Use profile.id as a marker file to detect if the directory belongs to this profile
  // NOTE: There's a TOCTOU race window between existsSync and readFileSync, but this is
  // acceptable because profile directory creation is infrequent and concurrent creation
  // is unlikely. The worst case is we increment the counter unnecessarily.
  while (existsSync(isolatedDir)) {
    const markerFile = join(isolatedDir, '.profile-id');
    if (existsSync(markerFile)) {
      try {
        const existingId = readFileSync(markerFile, 'utf-8').trim();
        if (existingId === profile.id) {
          // This directory belongs to us, use it
          break;
        }
      } catch {
        // Ignore read errors, treat as collision
      }
    }
    // Directory exists but belongs to different profile, try next counter
    counter++;
    sanitizedName = `${baseName}-${counter}`;
    isolatedDir = join(CLAUDE_PROFILES_DIR, sanitizedName);
  }

  // Create the profile directory if it doesn't exist
  if (!existsSync(isolatedDir)) {
    mkdirSync(isolatedDir, { recursive: true });
  }

  // Write a marker file with our profile ID for collision detection
  // Use 'wx' flag to atomically create file only if it doesn't exist (avoids TOCTOU race)
  const markerFile = join(isolatedDir, '.profile-id');
  try {
    writeFileSync(markerFile, profile.id, { encoding: 'utf-8', flag: 'wx' });
  } catch (err) {
    // EEXIST means file already exists, which is fine - we already own this directory
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      console.warn('[ProfileStorage] Failed to write marker file:', err);
    }
  }

  console.warn(`[ProfileStorage] Migrated profile "${profile.name}" from ~/.claude to ${isolatedDir}`);
  console.warn('[ProfileStorage] NOTE: Credentials remain at ~/.claude - user should re-authenticate in Settings > Accounts');

  return isolatedDir;
}

/**
 * Parse and migrate profile data from JSON.
 * Handles version migration and date parsing.
 * Shared helper used by both sync and async loaders.
 */
function parseAndMigrateProfileData(data: Record<string, unknown>): LoadedProfileStore | null {
  // Handle version migration
  if (data.version === 1) {
    // Migrate v1 to v2: add usage and rateLimitEvents fields
    data.version = STORE_VERSION;
    data.autoSwitch = DEFAULT_AUTO_SWITCH_SETTINGS;
  }

  if (data.version === STORE_VERSION) {
    // Track profiles that were migrated in this session
    const newlyMigratedProfileIds: string[] = [];
    let strippedLegacyTokens = false;

    // Parse dates and migrate profile data
    const profiles = data.profiles as ClaudeProfile[];
    data.profiles = profiles.map((p: ClaudeProfile) => {
      // MIGRATION: Clear cached oauthToken to prevent stale token issues
      // OAuth tokens expire in 8-12 hours. We now read fresh tokens from Keychain
      // instead of caching them. See: docs/LONG_LIVED_AUTH_PLAN.md
      if (p.oauthToken) {
        console.warn('[ProfileStorage] Migrating profile - removing cached oauthToken:', p.name);
      }

      // zeenha fork: flag cached values that may not have been encrypted by an OS-backed store.
      if (p.oauthToken !== undefined && !isSecretEnvelope(p.oauthToken)) {
        strippedLegacyTokens = true;
      }

      // Destructure to remove oauthToken and tokenCreatedAt from the profile
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { oauthToken: _, tokenCreatedAt: __, ...profileWithoutToken } = p;

      // MIGRATION: Move profiles from shared ~/.claude to isolated directories
      // This prevents interference with external Claude Code CLI usage
      let configDir = profileWithoutToken.configDir;
      if (usesLegacySharedDirectory(p)) {
        configDir = migrateProfileToIsolatedDirectory(p);
        // Track this profile as newly migrated (needs re-authentication)
        newlyMigratedProfileIds.push(p.id);
        console.warn('[ProfileStorage] Profile isolation migration:', {
          profileName: p.name,
          oldConfigDir: p.configDir,
          newConfigDir: configDir
        });
      }

      return {
        ...profileWithoutToken,
        configDir,  // Use migrated configDir
        createdAt: new Date(p.createdAt),
        lastUsedAt: p.lastUsedAt ? new Date(p.lastUsedAt) : undefined,
        usage: p.usage ? {
          ...p.usage,
          lastUpdated: new Date(p.usage.lastUpdated)
        } : undefined,
        rateLimitEvents: p.rateLimitEvents?.map(e => ({
          ...e,
          hitAt: new Date(e.hitAt),
          resetAt: new Date(e.resetAt)
        }))
      };
    });

    // Merge newly migrated profiles with any existing migratedProfileIds
    const existingMigrated = (data.migratedProfileIds as string[] | undefined) || [];
    const allMigratedIds = [...new Set([...existingMigrated, ...newlyMigratedProfileIds])];
    if (allMigratedIds.length > 0) {
      data.migratedProfileIds = allMigratedIds;
    }

    return { data: data as unknown as ProfileStoreData, strippedLegacyTokens };
  }

  return null;
}

/** zeenha fork: the last saved store, used when the main file cannot be read. */
const backupPath = (storePath: string): string => `${storePath}.bak`;

/** Null when the content is not a store this version can read. */
function parseStore(content: string): LoadedProfileStore | null {
  try {
    return parseAndMigrateProfileData(JSON.parse(content));
  } catch {
    // Parsing errors may contain snippets of the store, including cached credentials.
    return null;
  }
}

function loadBackup(storePath: string): LoadedProfileStore | null {
  try {
    const backup = parseStore(readFileSync(backupPath(storePath), 'utf-8'));
    if (backup) console.warn('[ProfileStorage] Could not read the profiles file; using its backup');
    return backup;
  } catch {
    return null;
  }
}

/**
 * Load profiles from disk
 */
export function loadProfileStore(storePath: string): ProfileStoreData | null {
  if (!existsSync(storePath)) return null;
  let store: LoadedProfileStore | null = null;
  try {
    store = parseStore(readFileSync(storePath, 'utf-8'));
  } catch {
    // Unreadable: fall back to the backup below.
  }
  if (!store) console.error('[ProfileStorage] Error loading profiles');
  return (store ?? loadBackup(storePath))?.data ?? null;
}

/**
 * Load profiles from disk (async, non-blocking)
 * Use this version for initialization to avoid blocking the main process.
 */
export async function loadProfileStoreAsync(storePath: string): Promise<ProfileStoreData | null> {
  return (await loadProfileStoreWithStatusAsync(storePath))?.data ?? null;
}

/**
 * Load profiles and report whether unsafe cached tokens need to be purged from disk.
 *
 * zeenha fork: a full disk once emptied this file, and the next start replaced
 * every account with the default one. An unreadable store now falls back to the
 * backup, and its content is kept in `.damaged` because the next save replaces it.
 */
export async function loadProfileStoreWithStatusAsync(storePath: string): Promise<LoadedProfileStore | null> {
  let content = '';
  try {
    // Read file directly - avoid TOCTOU race condition by not checking existence first
    // If file doesn't exist, readFile will throw ENOENT which we handle below
    content = await readFile(storePath, 'utf-8');
  } catch (error) {
    // ENOENT is expected if file doesn't exist yet
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  }

  const store = parseStore(content);
  if (store) return store;

  console.error('[ProfileStorage] Error loading profiles');
  if (content.trim()) {
    try {
      writeFileAtomicSync(`${storePath}.damaged`, content, { encoding: 'utf-8', mode: 0o600 });
    } catch {
      console.error('[ProfileStorage] Could not keep a copy of the damaged profiles file');
    }
  }
  return loadBackup(storePath);
}

/**
 * Save profiles to disk
 *
 * zeenha fork: written to a temporary file first, so a failed write (such as a
 * full disk) leaves the previous store in place. The backup gets the same data,
 * never the previous one, which may hold tokens this save removes.
 */
export function saveProfileStore(storePath: string, data: ProfileStoreData): void {
  try {
    const content = JSON.stringify(data, null, 2);
    const options = { encoding: 'utf-8', mode: 0o600 } as const;
    writeFileAtomicSync(storePath, content, options);
    writeFileAtomicSync(backupPath(storePath), content, options);
  } catch {
    console.error('[ProfileStorage] Error saving profiles');
  }
}

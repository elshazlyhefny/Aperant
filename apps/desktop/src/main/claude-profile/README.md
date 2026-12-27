# Claude Profile Module

This directory contains the refactored Claude profile management system, broken down into logical, maintainable modules.

## Architecture

The profile management system is organized using separation of concerns, with each module handling a specific responsibility:

```
(parent) claude-profile-manager.ts  # ClaudeProfileManager coordinator
(parent) secure-storage/secret-storage.ts  # Strict OS-backed credential storage
(parent) services/profile/api-profile-store.ts, profile-service.ts  # API profiles

claude-profile/
├── index.ts                 # Central export point
├── types.ts                 # Type definitions
├── usage-parser.ts          # Usage data parsing and reset time calculations
├── rate-limit-manager.ts    # Rate limit event tracking
├── profile-storage.ts       # Disk persistence (Claude OAuth profiles)
├── profile-scorer.ts        # Profile availability scoring and auto-switch logic
└── profile-utils.ts         # Helper utilities
```

## Modules

### 1. **usage-parser.ts**
Parses Claude `/usage` command output and calculates reset times.

**Key Functions:**
- `parseUsageOutput(usageOutput: string): ClaudeUsageData` - Parses full usage output
- `parseResetTime(resetTimeStr: string): Date` - Converts reset time strings to Date objects
- `classifyRateLimitType(resetTimeStr: string): 'session' | 'weekly'` - Determines rate limit type

### 2. **rate-limit-manager.ts**
Manages rate limit events and status tracking.

**Key Functions:**
- `recordRateLimitEvent(profile, resetTimeStr): ClaudeRateLimitEvent` - Records a rate limit hit
- `isProfileRateLimited(profile): {limited, type?, resetAt?}` - Checks current rate limit status
- `clearRateLimitEvents(profile): void` - Clears rate limit history

### 3. **profile-storage.ts**
Handles persistence of profile data to disk with version migration.

Claude OAuth tokens saved by Aperant are stored as `aperant-secret:v1:` envelopes through
[`secure-storage/secret-storage.ts`](../secure-storage/secret-storage.ts). If OS-backed
encryption is unavailable or fails, the save is rejected with no plaintext fallback.
This does not change how the Claude CLI stores its own credentials.

**Key Functions:**
- `loadProfileStore(storePath: string): ProfileStoreData | null` - Loads profiles from disk
- `saveProfileStore(storePath: string, data: ProfileStoreData): void` - Saves profiles to disk

Saves go through a temporary file and also write `claude-profiles.json.bak`. When the main file cannot
be read, the backup is loaded and the damaged content is kept in `claude-profiles.json.damaged`.

**Constants:**
- `STORE_VERSION` - Current storage format version
- `DEFAULT_AUTO_SWITCH_SETTINGS` - Default auto-switch configuration

### 4. **profile-scorer.ts**
Implements intelligent profile scoring and auto-switch logic.

**Key Functions:**
- `getBestAvailableProfile(profiles, settings, excludeProfileId?): ClaudeProfile | null` - Finds best profile based on usage/limits
- `shouldProactivelySwitch(profile, allProfiles, settings): {shouldSwitch, reason?, suggestedProfile?}` - Determines if proactive switch is needed
- `getProfilesSortedByAvailability(profiles): ClaudeProfile[]` - Sorts profiles by availability

**Scoring Criteria:**
1. Not rate-limited (highest priority)
2. Lower weekly usage (more important than session)
3. Lower session usage
4. Authenticated profiles

### 5. **profile-utils.ts**
Helper utilities for profile operations.

**Key Functions:**
- `generateProfileId(name, existingProfiles): string` - Generates unique profile IDs
- `createProfileDirectory(profileName): Promise<string>` - Creates profile directory
- `isProfileAuthenticated(profile): boolean` - Checks if profile has valid auth
- `hasValidToken(profile): boolean` - Validates OAuth token (1 year expiry)
- `expandHomePath(path): string` - Expands ~ in paths

**Constants:**
- `DEFAULT_CLAUDE_CONFIG_DIR` - Default Claude config location (~/.claude)
- `CLAUDE_PROFILES_DIR` - Additional profiles directory (~/.claude-profiles)

### 6. **types.ts**
Re-exports shared types for convenience and future extensibility.

### 7. **index.ts**
Central export point providing a clean public API for all profile functionality.

## Main Manager

The `claude-profile-manager.ts` (parent directory, `ClaudeProfileManager`) serves as the high-level coordinator for Claude OAuth accounts that:
- Delegates to specialized modules
- Manages the overall profile lifecycle
- Coordinates between different subsystems
- Provides the singleton instance

### Three-way split of profile modules

| Module | Responsibility |
|--------|----------------|
| `claude-profile-manager.ts` | Claude OAuth accounts: switching, rate limits, usage, auto-swap (persisted via `claude-profile/profile-storage.ts`) |
| `services/profile/api-profile-store.ts` | Only reader/writer of `userData/auto-claude/profiles.json` for API profiles, with locking and atomic modify |
| `services/profile/profile-service.ts` | Validation, CRUD, connection test and model discovery for API profiles, built on `api-profile-store` |

**Original size:** 903 lines
**Refactored size:** 509 lines (44% reduction)
**Total with modules:** 1197 lines (organized and maintainable)

## Usage

### Using the Main Manager
```typescript
import { getClaudeProfileManager } from './claude-profile-manager';

const manager = getClaudeProfileManager();
const profile = manager.getActiveProfile();
const usage = manager.updateProfileUsage(profileId, usageOutput);
```

### Using Individual Modules (Advanced)
```typescript
import { parseUsageOutput, isProfileRateLimited } from './claude-profile';

const usage = parseUsageOutput(output);
const status = isProfileRateLimited(profile);
```

## Benefits of Refactoring

1. **Separation of Concerns** - Each module has a single, well-defined responsibility
2. **Testability** - Modules can be unit tested independently
3. **Maintainability** - Easier to understand and modify specific functionality
4. **Reusability** - Modules can be imported individually when needed
5. **Readability** - Smaller files are easier to navigate and understand
6. **Type Safety** - Clear module boundaries with explicit TypeScript types

## Usage monitoring layout

`usage-monitor.ts` keeps the `UsageMonitor` class (scheduling, caching, failover, account swapping) and its public exports (`UsageMonitor`, `getUsageMonitor`, `getUsageEndpoint`, `detectProvider`, `ApiProvider`). Provider-specific logic lives in `usage/`:

```
usage/
├── providers/               # One adapter per provider + registry.ts
├── endpoints.ts             # getUsageEndpoint / detectProvider
├── usage-api-client.ts      # HTTP fetch of usage data
├── credential-resolver.ts   # Credential lookup for active/inactive profiles
├── active-profile-resolver.ts
├── availability-score.ts    # Swap-target scoring
├── provider-accounts.ts     # Codex / z.ai provider-account usage
├── usage-log.ts             # Logging helpers
└── types.ts
```

### Provider adapters

`usage/providers/registry.ts` lists the adapters. The outbound domain allowlist is derived from each adapter's `allowedDomains`.

| Provider | Adapter file | Usage endpoint (`usagePath`) | `allowedDomains` | Snapshot carries |
|----------|--------------|------------------------------|------------------|------------------|
| `anthropic` | `usage/providers/anthropic.ts` | `/api/oauth/usage` | `api.anthropic.com` | Session (5-hour) and weekly (7-day) percent with reset timestamps |
| `openai` | `usage/providers/openai.ts` | `/backend-api/wham/usage` | `chatgpt.com` | Codex usage normalized by `normalizeCodexResponse` (session and weekly percent with resets) |
| `zai` | `usage/providers/zai.ts` | `/api/monitor/usage/quota/limit` | `api.z.ai` | Quota percentages: 5-hour token quota as session, monthly quota as weekly, with reset timestamps |
| `zhipu` | `usage/providers/zhipu.ts` | `/api/monitor/usage/quota/limit` | `open.bigmodel.cn` | Same quota percentages as `zai` (shared `quota-limit.ts`) |
| `openrouter` | `usage/providers/openrouter.ts` | `/api/v1/key` | `openrouter.ai` | `creditUsage` in USD (spend-based, no session/weekly percent) |

Every other provider (`provider-detection` returns `'unknown'`) yields `{ kind: 'unsupported' }`: no usage is fetched.

Proactive swapping applies only when the active profile is an OAuth profile. API-key profiles can show usage but are not swapped automatically.

For the user-facing explanation, see [Usage and account switching](../../../../../guides/usage-and-account-switching.md).

### How to add a usage source

1. Create an adapter file in `usage/providers/` (endpoint, auth headers, response normalization).
2. Add the provider's domain to the adapter's `allowedDomains`; the registry derives the outbound allowlist from it.
3. Register the adapter in `usage/providers/registry.ts`.
4. Add the provider to `shared/utils/provider-detection.ts` (detection patterns, `getProviderLabel`, `getProviderBadgeColor`).
5. Add a row to the Provider adapters table above.

No change to `usage-monitor.ts` scheduling or failover is needed.

## Backward Compatibility

All existing imports continue to work without modification:
```typescript
import { getClaudeProfileManager } from './claude-profile-manager';
```

The public API of `ClaudeProfileManager` remains unchanged, ensuring zero breaking changes for existing code.

## Future Enhancements

Potential areas for future improvement:
- Add comprehensive unit tests for each module
- Implement profile import/export functionality
- Add profile usage analytics and reporting
- Enhance auto-switch algorithms with machine learning
- Add profile backup and restore capabilities

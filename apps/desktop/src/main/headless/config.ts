/**
 * zeenha fork: headless run configuration.
 *
 * Electron-free on purpose (the CLI runs without the app): no settings-utils,
 * project-store, claude-profile-manager, mcp-approval-store or app-logger here.
 * It never reads the installed app's userData/settings.json; a CI run gets its
 * settings from an explicit --config file, flags and the environment only.
 */

import { readFileSync } from 'node:fs';
import type { ProviderAccount } from '../../shared/types/provider-account';
import type { WebhookFormat } from '../../shared/types/settings';
import { readProjectRepoConfig } from '../ai/worktree/project-repo-config';
import { readApprovedProjectMcpOptions } from '../ai/mcp/project-settings';
import type { McpApprovals } from '../ai/mcp/mcp-approval';
import { parseEnvPassthrough } from '../ai/security/child-env';
import { parseSandboxMode } from '../ai/security/sandbox';
import { parseWebFetchProvider } from '../ai/tools/providers/types';
import type { SerializableSessionConfig } from '../ai/agent/types';

const WEBHOOK_FORMATS: readonly string[] = ['auto', 'slack', 'teams', 'discord'];

export interface HeadlessProjectConfig {
  mainBranch?: string;
  pushNewBranches?: boolean;
  envPassthrough?: unknown;
  bashSandbox?: unknown;
  webFetchProvider?: unknown;
  /** Daemon only: how many queued tasks may run at once. */
  maxParallelTasks?: number;
  /**
   * zeenha fork: headless-only fallback when task_metadata.json has no tokenBudget.
   * Never read from desktop settings.
   */
  defaultTokenBudget?: number;
}

export interface HeadlessWebhookConfig {
  /** Daemon only: `serve` sends the webhook only when this is true. `run` ignores it. */
  enabled?: boolean;
  url?: string;
  /** HMAC signing secret. Config file only for `serve`; `run` also reads APERANT_WEBHOOK_SECRET. */
  secret?: string;
  /** zeenha fork: payload format; 'auto' (or unset) detects it from the URL. */
  format?: 'auto' | WebhookFormat;
  events?: Partial<{ reviewReady: boolean; failed: boolean; blocked: boolean; prOpened: boolean }>;
}

/**
 * Write task outcomes back to the source issue. Everything is off by default.
 * `jira.enabled` is an addition: the Jira settings need an on/off switch.
 */
export interface HeadlessWritebackConfig {
  github?: boolean;
  gitlab?: boolean;
  /** Legacy `true` means comments only; the object form adds an opt-in review-state move. */
  linear?: boolean | {
    enabled?: boolean;
    transitionOnReview?: boolean;
    transitionStateName?: string;
  };
  jira?: {
    enabled?: boolean;
    comment?: boolean;
    transitionOnReview?: boolean;
    transitionStatusName?: string;
  };
  azureBoards?: {
    enabled?: boolean;
    transitionOnReview?: boolean;
    transitionStateName?: string;
  };
}

/** zeenha fork: agent memory for headless runs. On unless `enabled` is false, as in the app. */
export interface HeadlessMemoryConfig {
  enabled?: boolean;
}

export interface HeadlessConfig {
  /** Explicit path to Aperant’s Codex OAuth token file for runs outside Electron. */
  codexTokenFilePath?: string;
  providerAccounts?: ProviderAccount[];
  globalPriorityOrder?: string[];
  providerAgentConfig?: Record<string, unknown>;
  project?: HeadlessProjectConfig;
  webhook?: HeadlessWebhookConfig;
  writeback?: HeadlessWritebackConfig;
  memory?: HeadlessMemoryConfig;
}

export interface HeadlessFlags {
  baseBranch?: string;
  /** --no-push */
  noPush?: boolean;
}

export interface HeadlessProjectSettings {
  baseBranch: string;
  pushNewBranches: boolean;
  envPassthrough: string[];
  bashSandbox: ReturnType<typeof parseSandboxMode>;
  webFetchProvider: ReturnType<typeof parseWebFetchProvider>;
  prOnlyLanding: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Return why a Linear review-state target is unusable, or null if it is valid. */
export function linearTransitionStateNameProblem(name: unknown): string | null {
  if (name === undefined) return 'must be a non-blank state name';
  if (typeof name !== 'string') return 'must be a string';
  const trimmed = name.trim();
  if (!trimmed) return 'must be a non-blank state name';
  if (trimmed.length > 100) return 'must be at most 100 characters';
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject even controls that trimming would remove
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'must not contain control characters';
  return null;
}

/** Load the optional --config file. Missing path = defaults; a bad explicit file throws. */
export function loadHeadlessConfig(configPath?: string): HeadlessConfig {
  if (!configPath) return {};

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf-8'));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read config file ${configPath}: ${reason}`);
  }
  if (!isRecord(raw)) {
    throw new Error(`Config file ${configPath} must contain a JSON object`);
  }

  const config: HeadlessConfig = {};
  if (typeof raw.codexTokenFilePath === 'string') config.codexTokenFilePath = raw.codexTokenFilePath;
  if (raw.providerAccounts !== undefined) {
    if (!Array.isArray(raw.providerAccounts)) {
      throw new Error(`Config file ${configPath}: providerAccounts must be an array`);
    }
    config.providerAccounts = raw.providerAccounts as ProviderAccount[];
  }
  if (raw.globalPriorityOrder !== undefined) {
    if (!Array.isArray(raw.globalPriorityOrder) || !raw.globalPriorityOrder.every((id) => typeof id === 'string')) {
      throw new Error(`Config file ${configPath}: globalPriorityOrder must be an array of account ids`);
    }
    config.globalPriorityOrder = raw.globalPriorityOrder as string[];
  }
  if (raw.providerAgentConfig !== undefined) {
    if (!isRecord(raw.providerAgentConfig)) {
      throw new Error(`Config file ${configPath}: providerAgentConfig must be an object`);
    }
    config.providerAgentConfig = raw.providerAgentConfig;
  }
  if (raw.project !== undefined) {
    if (!isRecord(raw.project)) {
      throw new Error(`Config file ${configPath}: project must be an object`);
    }
    const {
      mainBranch,
      pushNewBranches,
      envPassthrough,
      bashSandbox,
      webFetchProvider,
      maxParallelTasks,
      defaultTokenBudget,
    } = raw.project;
    if (mainBranch !== undefined && typeof mainBranch !== 'string') {
      throw new Error(`Config file ${configPath}: project.mainBranch must be a string`);
    }
    if (pushNewBranches !== undefined && typeof pushNewBranches !== 'boolean') {
      throw new Error(`Config file ${configPath}: project.pushNewBranches must be a boolean`);
    }
    if (
      maxParallelTasks !== undefined &&
      (typeof maxParallelTasks !== 'number' || !Number.isInteger(maxParallelTasks) || maxParallelTasks < 1)
    ) {
      throw new Error(`Config file ${configPath}: project.maxParallelTasks must be a positive integer`);
    }
    if (
      defaultTokenBudget !== undefined &&
      (typeof defaultTokenBudget !== 'number' || !Number.isInteger(defaultTokenBudget) || defaultTokenBudget < 1)
    ) {
      throw new Error(
        `Config file ${configPath}: project.defaultTokenBudget must be a positive integer (omit it for no default)`,
      );
    }
    config.project = { mainBranch, pushNewBranches, envPassthrough, bashSandbox, webFetchProvider, maxParallelTasks };
    if (defaultTokenBudget !== undefined) config.project.defaultTokenBudget = defaultTokenBudget;
  }
  if (raw.webhook !== undefined) {
    if (!isRecord(raw.webhook)) {
      throw new Error(`Config file ${configPath}: webhook must be an object`);
    }
    const { enabled, url, secret, events, format } = raw.webhook;
    if (format !== undefined && !(typeof format === 'string' && WEBHOOK_FORMATS.includes(format))) {
      throw new Error(`Config file ${configPath}: webhook.format must be one of auto, slack, teams, discord`);
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new Error(`Config file ${configPath}: webhook.enabled must be a boolean`);
    }
    if (url !== undefined && typeof url !== 'string') {
      throw new Error(`Config file ${configPath}: webhook.url must be a string`);
    }
    if (secret !== undefined && typeof secret !== 'string') {
      throw new Error(`Config file ${configPath}: webhook.secret must be a string`);
    }
    const webhook: HeadlessWebhookConfig = {};
    if (enabled !== undefined) webhook.enabled = enabled;
    if (url !== undefined) webhook.url = url;
    if (secret !== undefined) webhook.secret = secret;
    if (format !== undefined) webhook.format = format as HeadlessWebhookConfig['format'];
    if (events !== undefined) {
      if (!isRecord(events)) {
        throw new Error(`Config file ${configPath}: webhook.events must be an object`);
      }
      const parsed: NonNullable<HeadlessWebhookConfig['events']> = {};
      for (const key of ['reviewReady', 'failed', 'blocked', 'prOpened'] as const) {
        const value = events[key];
        if (value === undefined) continue;
        if (typeof value !== 'boolean') {
          throw new Error(`Config file ${configPath}: webhook.events.${key} must be a boolean`);
        }
        parsed[key] = value;
      }
      webhook.events = parsed;
    }
    config.webhook = webhook;
  }
  if (raw.writeback !== undefined) {
    if (!isRecord(raw.writeback)) {
      throw new Error(`Config file ${configPath}: writeback must be an object`);
    }
    const writeback: HeadlessWritebackConfig = {};
    for (const key of ['github', 'gitlab'] as const) {
      const value = raw.writeback[key];
      if (value === undefined) continue;
      if (typeof value !== 'boolean') {
        throw new Error(`Config file ${configPath}: writeback.${key} must be a boolean`);
      }
      writeback[key] = value;
    }
    const linear = raw.writeback.linear;
    if (typeof linear === 'boolean') {
      writeback.linear = linear;
    } else if (linear !== undefined) {
      if (!isRecord(linear)) {
        throw new Error(`Config file ${configPath}: writeback.linear must be a boolean or an object`);
      }
      const parsed: Exclude<HeadlessWritebackConfig['linear'], boolean | undefined> = {};
      for (const key of ['enabled', 'transitionOnReview'] as const) {
        const value = linear[key];
        if (value === undefined) continue;
        if (typeof value !== 'boolean') {
          throw new Error(`Config file ${configPath}: writeback.linear.${key} must be a boolean`);
        }
        parsed[key] = value;
      }
      const { transitionStateName } = linear;
      if (transitionStateName !== undefined && typeof transitionStateName !== 'string') {
        throw new Error(`Config file ${configPath}: writeback.linear.transitionStateName must be a string`);
      }
      // zeenha fork: the move is opt-in. Reject unsafe names rather than letting
      // normalization silently change the target or substitute 'In Review'.
      if (parsed.transitionOnReview === true) {
        const problem = linearTransitionStateNameProblem(transitionStateName);
        if (problem !== null) {
          throw new Error(
            `Config file ${configPath}: writeback.linear.transitionStateName ${problem} when transitionOnReview is true`,
          );
        }
      }
      if (transitionStateName !== undefined) {
        parsed.transitionStateName = parsed.transitionOnReview === true ? transitionStateName.trim() : transitionStateName;
      }
      writeback.linear = parsed;
    }
    const jira = raw.writeback.jira;
    if (jira !== undefined) {
      if (!isRecord(jira)) {
        throw new Error(`Config file ${configPath}: writeback.jira must be an object`);
      }
      const parsed: NonNullable<HeadlessWritebackConfig['jira']> = {};
      for (const key of ['enabled', 'comment', 'transitionOnReview'] as const) {
        const value = jira[key];
        if (value === undefined) continue;
        if (typeof value !== 'boolean') {
          throw new Error(`Config file ${configPath}: writeback.jira.${key} must be a boolean`);
        }
        parsed[key] = value;
      }
      if (jira.transitionStatusName !== undefined) {
        if (typeof jira.transitionStatusName !== 'string') {
          throw new Error(`Config file ${configPath}: writeback.jira.transitionStatusName must be a string`);
        }
        parsed.transitionStatusName = jira.transitionStatusName;
      }
      writeback.jira = parsed;
    }
    const azureBoards = raw.writeback.azureBoards;
    if (azureBoards !== undefined) {
      if (!isRecord(azureBoards)) {
        throw new Error(`Config file ${configPath}: writeback.azureBoards must be an object`);
      }
      const parsed: NonNullable<HeadlessWritebackConfig['azureBoards']> = {};
      for (const key of ['enabled', 'transitionOnReview'] as const) {
        const value = azureBoards[key];
        if (value === undefined) continue;
        if (typeof value !== 'boolean') {
          throw new Error(`Config file ${configPath}: writeback.azureBoards.${key} must be a boolean`);
        }
        parsed[key] = value;
      }
      if (azureBoards.transitionStateName !== undefined) {
        if (typeof azureBoards.transitionStateName !== 'string') {
          throw new Error(`Config file ${configPath}: writeback.azureBoards.transitionStateName must be a string`);
        }
        parsed.transitionStateName = azureBoards.transitionStateName;
      }
      writeback.azureBoards = parsed;
    }
    config.writeback = writeback;
  }
  if (raw.memory !== undefined) {
    if (!isRecord(raw.memory)) {
      throw new Error(`Config file ${configPath}: memory must be an object`);
    }
    const { enabled } = raw.memory;
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new Error(`Config file ${configPath}: memory.enabled must be a boolean`);
    }
    config.memory = enabled === undefined ? {} : { enabled };
  }
  return config;
}

/** base branch: flag > .aperant.json > config > 'main'. */
export function resolveProjectSettings(
  projectPath: string,
  config: HeadlessConfig,
  flags: HeadlessFlags = {},
): HeadlessProjectSettings {
  const baseBranch =
    flags.baseBranch ||
    readProjectRepoConfig(projectPath).baseBranch ||
    config.project?.mainBranch ||
    'main';
  return {
    baseBranch,
    pushNewBranches: flags.noPush ? false : (config.project?.pushNewBranches ?? true),
    envPassthrough: parseEnvPassthrough(config.project?.envPassthrough),
    bashSandbox: parseSandboxMode(config.project?.bashSandbox),
    // zeenha fork: unknown or missing = 'jina'.
    webFetchProvider: parseWebFetchProvider(config.project?.webFetchProvider),
    // zeenha fork: headless work always lands through a pull request. There is
    // deliberately no flag or config key to switch this off.
    prOnlyLanding: true,
  };
}

// Nothing is approved headless, so repo-supplied custom MCP servers and Chrome
// executables stay off: a cloned repository must not start processes in CI.
const NO_APPROVALS: McpApprovals = { servers: [], chromeExecutables: [] };

/** Mirrors AgentManager.mcpOptionsForProject with an empty approvals object. */
export function mcpOptionsForHeadless(
  projectPath: string,
  autoBuildPath = '.auto-claude',
): NonNullable<SerializableSessionConfig['mcpOptions']> {
  const settings = readApprovedProjectMcpOptions(projectPath, autoBuildPath, NO_APPROVALS);
  return {
    context7Enabled: settings.context7Enabled,
    memoryEnabled: !!process.env.GRAPHITI_MCP_URL,
    electronMcpEnabled: settings.electronMcpEnabled,
    chromeDevtoolsMcpEnabled: settings.chromeDevtoolsMcpEnabled,
    chromeDevtoolsExecutable: settings.chromeDevtoolsExecutable,
    chromeDevtoolsWebmcp: settings.chromeDevtoolsWebmcp,
    chromeDevtoolsSecureOrigins: settings.chromeDevtoolsSecureOrigins,
    agentMcpOverrides: settings.agentMcpOverrides,
    customServers: settings.customServers,
  };
}

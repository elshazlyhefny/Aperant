/**
 * zeenha fork: read-only project readiness check for the desktop app.
 *
 * Checks the Git state, the locally configured account for each pipeline phase and
 * whether the selected Bash isolation mode can run here. It reads desktop settings
 * only (never the headless CLI config), runs no child process other than
 * `git rev-parse`, and never refreshes tokens, reads the keychain, starts workers
 * or contacts a provider. Key validity and quota are reported as unverified.
 *
 * Keep this module free of Electron, the auth resolver, the profile manager,
 * settings-utils and project-store: project-readiness-safety.test.ts enforces it.
 */

import type { Project } from '../shared/types/project';
import type { ProviderAccount } from '../shared/types/provider-account';
import {
  READINESS_PHASES,
  type ReadinessCheck,
  type ReadinessCheckCode,
  type ReadinessPhase,
  type ReadinessReport
} from '../shared/types/readiness';
import type { AppSettings, MixedPhaseConfig } from '../shared/types/settings';
import { resolveModelId } from './ai/config/phase-config';
import { parseSandboxMode } from './ai/security/sandbox';
import { deriveSandboxStatus, getSandboxAvailability } from './ai/security/sandbox-status';
import { readProjectRepoConfig } from './ai/worktree/project-repo-config';
import {
  detectProviderFromModel,
  hasValue,
  inspectAccountLocally,
  type LocalCredential,
  orderQueue
} from './headless/credential-inspection';
import { resolveBaseRef, revParse } from './headless/git-probe';

export interface ProjectReadinessOptions {
  project: Pick<Project, 'id' | 'path' | 'settings'>;
  /** Desktop settings from readSettingsFile(); undefined when the file is missing or unreadable. */
  settings: Partial<AppSettings> | undefined;
  /** Used only for the git environment. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Sandbox tool lookup injection. */
  findTool?: (name: string) => string | null;
  platformName?: 'linux' | 'darwin' | 'win32';
  now?: () => number;
}

const PROJECT_DEFAULT_MARKER = '__project_default__';

function notApplicable(code: ReadinessCheckCode): ReadinessCheck {
  return { code, status: 'not_applicable', blocking: false, messageKey: 'notApplicable' };
}

/**
 * Same normalisation as normalizeBranchName in base-branch.ts (trim, ignore the
 * project-default marker, strip one leading `origin/`), which this module must not
 * import. Unlike it, an invalid name is kept, so resolveBaseRef reports a bad value
 * such as `main~1` instead of silently falling through to a detected trunk.
 */
function projectBaseBranch(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === PROJECT_DEFAULT_MARKER) return undefined;
  return trimmed.replace(/^origin\//, '') || undefined;
}

function checkBaseRef(
  root: string,
  settings: Project['settings'] | undefined,
  env: NodeJS.ProcessEnv
): ReadinessCheck {
  const code = 'git.base_ref';
  let base: string;
  let source: string;
  const projectBase = projectBaseBranch(settings?.mainBranch);
  const repoBase = projectBase ? undefined : readProjectRepoConfig(root).baseBranch;
  if (projectBase) {
    base = projectBase;
    source = 'project';
  } else if (repoBase) {
    base = repoBase;
    source = '.aperant.json';
  } else {
    const detected = ['main', 'master'].find((name) => resolveBaseRef(root, name, env) !== null);
    base = detected ?? 'main';
    source = detected ? 'detected' : 'default';
  }

  const ref = resolveBaseRef(root, base, env);
  if (!ref) {
    return {
      code,
      status: 'unavailable',
      blocking: true,
      messageKey: 'baseRefMissing',
      guidanceKey: 'baseRef',
      params: { base, source },
      fixAction: { kind: 'project', section: 'general' }
    };
  }
  return { code, status: 'valid', blocking: false, messageKey: 'baseRefFound', params: { base, ref, source } };
}

function checkGit(projectPath: string, settings: Project['settings'] | undefined, env: NodeJS.ProcessEnv): ReadinessCheck[] {
  // An empty path would make git run in the app's own working directory.
  const root = hasValue(projectPath) ? revParse(projectPath, env, '--show-toplevel') : null;
  if (!root) {
    return [
      {
        code: 'git.repository',
        status: 'unavailable',
        blocking: true,
        messageKey: 'gitNoRepository',
        guidanceKey: 'gitInit'
      },
      notApplicable('git.commit'),
      notApplicable('git.base_ref')
    ];
  }
  const commit: ReadinessCheck = revParse(root, env, '--verify', '--quiet', 'HEAD^{commit}')
    ? { code: 'git.commit', status: 'valid', blocking: false, messageKey: 'gitCommit' }
    : {
        code: 'git.commit',
        status: 'unavailable',
        blocking: true,
        messageKey: 'gitNoCommit',
        guidanceKey: 'gitInitialCommit'
      };
  return [
    { code: 'git.repository', status: 'valid', blocking: false, messageKey: 'gitRepository' },
    commit,
    checkBaseRef(root, settings, env)
  ];
}

type AssignmentSource = 'defaultTaskAgent' | 'mixedProfile' | 'legacy';

/** The phase routing a new task would get (applyDefaultTaskAgent), without calling the runtime resolvers. */
function phaseRouting(settings: Partial<AppSettings> | undefined): {
  source: AssignmentSource;
  phases?: Partial<MixedPhaseConfig>;
} {
  if (settings?.defaultTaskAgent) return { source: 'defaultTaskAgent', phases: settings.defaultTaskAgent.phases ?? {} };
  if (settings?.customMixedProfileActive && settings.customMixedPhaseConfig) {
    return { source: 'mixedProfile', phases: settings.customMixedPhaseConfig };
  }
  return { source: 'legacy' };
}

function checkPhaseCredentials(phase: ReadinessPhase, settings: Partial<AppSettings> | undefined): ReadinessCheck {
  const code = `credentials.${phase}` as const;
  const accounts = (Array.isArray(settings?.providerAccounts) ? settings.providerAccounts : []).filter(
    (account): account is ProviderAccount => typeof account?.provider === 'string'
  );
  const priority = Array.isArray(settings?.globalPriorityOrder) ? settings.globalPriorityOrder : [];
  const routing = phaseRouting(settings);
  const source = routing.source;

  let provider: string;
  let queue: ProviderAccount[];
  if (routing.phases) {
    const assigned = routing.phases[phase]?.provider;
    if (!hasValue(assigned)) {
      return {
        code,
        status: 'unavailable',
        blocking: true,
        messageKey: 'credentialsNoProvider',
        guidanceKey: 'credentialsNoProvider',
        params: { phase, source },
        fixAction: { kind: 'app', section: 'agent' }
      };
    }
    provider = assigned;
    // Same ranking as phase-connection.ts: only accounts of the routed provider, in priority order.
    queue = orderQueue(
      accounts.filter((account) => account.provider === provider),
      priority,
      null
    );
  } else {
    // Legacy: the runtime walks every account with the default model's provider first.
    provider = detectProviderFromModel(resolveModelId('sonnet')) ?? 'anthropic';
    queue = orderQueue(accounts, priority, provider);
  }

  // The first locally complete account wins; otherwise the first untestable one.
  let unverified: { account: ProviderAccount; credential: LocalCredential } | undefined;
  for (const account of queue) {
    // Never pass a file check: the Codex token file is neither read nor stat'ed.
    const credential = inspectAccountLocally(account, { treatCodexOauthAsUnverified: true });
    if (credential?.status === 'valid') {
      return {
        code,
        status: 'valid',
        blocking: false,
        messageKey: 'credentialsValid',
        params: { phase, provider: credential.provider, account: account.name ?? '', source }
      };
    }
    if (credential && !unverified) unverified = { account, credential };
  }
  if (unverified) {
    return {
      code,
      status: 'unverified',
      blocking: false,
      messageKey: 'credentialsOauthUnverified',
      params: { phase, provider: unverified.credential.provider, account: unverified.account.name ?? '', source }
    };
  }
  return {
    code,
    status: 'unavailable',
    blocking: true,
    messageKey: 'credentialsMissing',
    guidanceKey: 'credentialsMissing',
    params: { phase, provider },
    fixAction: { kind: 'app', section: 'accounts' }
  };
}

function checkSandbox(options: ProjectReadinessOptions): ReadinessCheck {
  const code = 'sandbox.mode';
  const mode = parseSandboxMode(options.project.settings?.bashSandbox);
  if (mode === 'off') return { code, status: 'not_applicable', blocking: false, messageKey: 'sandboxOff' };

  const availability = getSandboxAvailability({ find: options.findTool, platformName: options.platformName });
  const status = deriveSandboxStatus(availability, mode);
  const { tool, installHint, unsupportedModes } = availability;
  if (status === 'active') {
    return { code, status: 'valid', blocking: false, messageKey: 'sandboxActive', params: { mode, tool } };
  }

  // A tool install can't fix a mode that the OS doesn't support.
  const modeUnsupported = unsupportedModes?.includes(mode) ?? false;
  const guidanceKey = modeUnsupported
    ? 'sandboxModeUnsupported'
    : status === 'tool-missing'
      ? 'sandboxToolMissing'
      : 'sandboxUnsupported';
  return {
    code,
    status: 'unavailable',
    blocking: true,
    messageKey: 'sandboxUnavailable',
    guidanceKey,
    params: { mode, tool, installHint: installHint ?? null, reason: modeUnsupported ? 'mode-unsupported' : status },
    fixAction: { kind: 'project', section: 'security' }
  };
}

export function runProjectReadiness(options: ProjectReadinessOptions): ReadinessReport {
  const { project, settings } = options;
  const env = options.env ?? process.env;
  const checks: ReadinessCheck[] = [
    ...checkGit(project.path, project.settings, env),
    ...READINESS_PHASES.map((phase) => checkPhaseCredentials(phase, settings)),
    // Key validity, scopes and quota would need a request to the provider.
    { code: 'credentials.remote', status: 'unverified', blocking: false, messageKey: 'remoteNotVerified' },
    checkSandbox(options)
  ];
  return {
    version: 1,
    projectId: project.id,
    ready: !checks.some((check) => check.status === 'unavailable' && check.blocking),
    checkedAt: (options.now ?? Date.now)(),
    checks
  };
}

/** zeenha fork: fixture tests for the read-only project readiness check, using real temporary Git repos. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectSettings } from '../../shared/types/project';
import type { ProviderAccount } from '../../shared/types/provider-account';
import type { ReadinessCheckCode, ReadinessReport } from '../../shared/types/readiness';
import type { AppSettings, MixedPhaseConfig, MixedPhaseEntry } from '../../shared/types/settings';
import { type ProjectReadinessOptions, runProjectReadiness } from '../project-readiness';

const API_KEY = 'sk-readiness-SECRET-123456';
const BASE_URL = 'https://proxy.example.invalid/SECRET-BASE-URL';
const COMMIT_ARGS = [
  '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.git/no-hooks',
  'commit', '--allow-empty', '-q', '-m', 'init',
];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'readiness-'));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function repo({ commit = true }: { commit?: boolean } = {}): string {
  const dir = tempDir();
  git(dir, 'init', '-q', '-b', 'main');
  if (commit) git(dir, ...COMMIT_ARGS);
  return dir;
}

function account(overrides: Partial<ProviderAccount>): ProviderAccount {
  return {
    id: 'acct', provider: 'anthropic', name: 'Work', authType: 'api-key', billingModel: 'pay-per-use',
    apiKey: API_KEY, baseUrl: BASE_URL, createdAt: 0, updatedAt: 0, ...overrides,
  };
}

function entry(provider: MixedPhaseEntry['provider']): MixedPhaseEntry {
  return { provider, modelId: 'model', thinkingLevel: 'medium' } as MixedPhaseEntry;
}

function phases(byPhase: Partial<Record<keyof MixedPhaseConfig, MixedPhaseEntry | undefined>>): MixedPhaseConfig {
  return byPhase as MixedPhaseConfig;
}

const ANTHROPIC_SETTINGS: Partial<AppSettings> = { providerAccounts: [account({})] };

function run(
  dir: string,
  projectSettings: Partial<ProjectSettings> = {},
  // 'none' stands for a missing settings file (an explicit undefined would pick the default).
  settings: Partial<AppSettings> | 'none' = ANTHROPIC_SETTINGS,
  extra: Partial<ProjectReadinessOptions> = {},
): ReadinessReport {
  return runProjectReadiness({
    project: { id: `project-${path.basename(dir)}`, path: dir, settings: projectSettings as ProjectSettings },
    settings: settings === 'none' ? undefined : settings,
    findTool: () => '/usr/bin/fixture',
    platformName: 'linux',
    now: () => 42,
    ...extra,
  });
}

function find(report: ReadinessReport, code: ReadinessCheckCode) {
  const check = report.checks.find((c) => c.code === code);
  if (!check) throw new Error(`missing ${code}`);
  return check;
}

const GIT_CODES = ['git.repository', 'git.commit', 'git.base_ref'] as const;
const PHASE_CODES = ['credentials.spec', 'credentials.planning', 'credentials.coding', 'credentials.qa'] as const;

describe('runProjectReadiness: Git', () => {
  it('reports a folder that is not a repository once', () => {
    const report = run(tempDir());
    expect(find(report, 'git.repository')).toMatchObject({
      status: 'unavailable', blocking: true, messageKey: 'gitNoRepository', guidanceKey: 'gitInit',
    });
    expect(find(report, 'git.commit')).toMatchObject({ status: 'not_applicable', blocking: false, messageKey: 'notApplicable' });
    expect(find(report, 'git.base_ref')).toMatchObject({ status: 'not_applicable', blocking: false });
    expect(report.ready).toBe(false);
  });

  it('reports a project path that no longer exists without throwing', () => {
    const report = run(path.join(tempDir(), 'gone'));
    expect(find(report, 'git.repository').status).toBe('unavailable');
  });

  it('reports a repo without a commit', () => {
    const report = run(repo({ commit: false }));
    expect(find(report, 'git.commit')).toMatchObject({
      status: 'unavailable', blocking: true, messageKey: 'gitNoCommit', guidanceKey: 'gitInitialCommit',
    });
    expect(find(report, 'git.base_ref')).toMatchObject({
      status: 'unavailable', params: { base: 'main', source: 'default' }, fixAction: { kind: 'project', section: 'general' },
    });
    expect(report.ready).toBe(false);
  });

  it('reports a missing base ref with a Project > General fix', () => {
    const check = find(run(repo(), { mainBranch: 'develop' }), 'git.base_ref');
    expect(check).toMatchObject({
      status: 'unavailable', blocking: true, messageKey: 'baseRefMissing', guidanceKey: 'baseRef',
      params: { base: 'develop', source: 'project' }, fixAction: { kind: 'project', section: 'general' },
    });
  });

  it('passes a local-only repository with no remotes', () => {
    const report = run(repo());
    for (const code of GIT_CODES) expect(find(report, code)).toMatchObject({ status: 'valid', blocking: false });
    expect(find(report, 'git.base_ref').params).toEqual({ base: 'main', ref: 'main', source: 'detected' });
    expect(report.ready).toBe(true);
  });

  it('accepts an origin-tracking ref without a local branch', () => {
    const dir = repo();
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'branch', '-m', 'main', 'other');
    const check = find(run(dir, { mainBranch: 'main' }), 'git.base_ref');
    expect(check).toMatchObject({ status: 'valid', params: { base: 'main', ref: 'origin/main', source: 'project' } });
  });

  it('keeps a revision expression and reports it instead of falling back', () => {
    const check = find(run(repo(), { mainBranch: 'main~1' }), 'git.base_ref');
    expect(check).toMatchObject({ status: 'unavailable', params: { base: 'main~1', source: 'project' } });
  });

  it('strips a leading origin/ from the project base branch', () => {
    const check = find(run(repo(), { mainBranch: 'origin/main' }), 'git.base_ref');
    expect(check).toMatchObject({ status: 'valid', params: { base: 'main', ref: 'main' } });
  });

  it('ignores the project-default marker', () => {
    const check = find(run(repo(), { mainBranch: '__project_default__' }), 'git.base_ref');
    expect(check).toMatchObject({ status: 'valid', params: { source: 'detected' } });
  });

  it('uses the .aperant.json base branch when mainBranch is unset', () => {
    const dir = repo();
    git(dir, 'branch', 'trunk');
    writeFileSync(path.join(dir, '.aperant.json'), JSON.stringify({ baseBranch: 'trunk' }));
    const check = find(run(dir), 'git.base_ref');
    expect(check).toMatchObject({ status: 'valid', params: { base: 'trunk', ref: 'trunk', source: '.aperant.json' } });
  });

  it('detects master when main does not exist', () => {
    const dir = repo();
    git(dir, 'branch', '-m', 'main', 'master');
    expect(find(run(dir), 'git.base_ref').params).toEqual({ base: 'master', ref: 'master', source: 'detected' });
  });
});

describe('runProjectReadiness: credentials', () => {
  it('flags a phase routed to a provider with no account', () => {
    const report = run(repo(), {}, {
      providerAccounts: [account({})],
      defaultTaskAgent: {
        mode: 'both',
        phases: phases({ spec: entry('anthropic'), planning: entry('anthropic'), coding: entry('openai'), qa: entry('anthropic') }),
      },
    });
    expect(find(report, 'credentials.coding')).toMatchObject({
      status: 'unavailable', blocking: true, messageKey: 'credentialsMissing', guidanceKey: 'credentialsMissing',
      params: { phase: 'coding', provider: 'openai' }, fixAction: { kind: 'app', section: 'accounts' },
    });
    for (const code of ['credentials.spec', 'credentials.planning', 'credentials.qa'] as const) {
      expect(find(report, code)).toMatchObject({
        status: 'valid', messageKey: 'credentialsValid',
        params: { provider: 'anthropic', account: 'Work', source: 'defaultTaskAgent' },
      });
    }
    expect(report.ready).toBe(false);
  });

  it('flags a routed phase with no provider and links to Agent settings', () => {
    const report = run(repo(), {}, {
      providerAccounts: [account({})],
      defaultTaskAgent: {
        mode: 'claude',
        phases: phases({ spec: entry('anthropic'), planning: entry('anthropic'), coding: entry('anthropic') }),
      },
    });
    expect(find(report, 'credentials.qa')).toMatchObject({
      status: 'unavailable', blocking: true, messageKey: 'credentialsNoProvider', guidanceKey: 'credentialsNoProvider',
      params: { phase: 'qa', source: 'defaultTaskAgent' }, fixAction: { kind: 'app', section: 'agent' },
    });
  });

  it('reports Claude OAuth as unverified without blocking', () => {
    const report = run(repo(), {}, {
      providerAccounts: [account({ authType: 'oauth', apiKey: undefined, claudeProfileId: 'profile-1' })],
    });
    for (const code of PHASE_CODES) {
      expect(find(report, code)).toMatchObject({
        status: 'unverified', blocking: false, messageKey: 'credentialsOauthUnverified',
        params: { provider: 'anthropic', account: 'Work', source: 'legacy' },
      });
    }
    expect(report.ready).toBe(true);
  });

  it('reports a routed Codex OAuth account as unverified', () => {
    const tokenFile = path.join(tempDir(), 'codex-tokens.json');
    const report = run(repo(), {}, {
      providerAccounts: [account({}), account({ id: 'codex', provider: 'openai', authType: 'oauth', apiKey: undefined, name: 'Codex' })],
      defaultTaskAgent: {
        mode: 'both',
        phases: phases({ spec: entry('anthropic'), planning: entry('anthropic'), coding: entry('openai'), qa: entry('anthropic') }),
      },
      // A configured token file path must not be read or required.
      codexTokenFilePath: tokenFile,
    } as Partial<AppSettings>);
    expect(find(report, 'credentials.coding')).toMatchObject({
      status: 'unverified', blocking: false, params: { provider: 'openai', account: 'Codex' },
    });
  });

  it('treats a rejected key as unavailable', () => {
    const report = run(repo(), {}, { providerAccounts: [account({ keyStatus: 'rejected' })] });
    for (const code of PHASE_CODES) expect(find(report, code)).toMatchObject({ status: 'unavailable', blocking: true });
  });

  it('treats a session-only account without a key as unavailable', () => {
    const report = run(repo(), {}, { providerAccounts: [account({ apiKey: undefined, apiKeySessionOnly: true })] });
    expect(find(report, 'credentials.spec').status).toBe('unavailable');
  });

  it('accepts a provider that needs no credentials', () => {
    const report = run(repo(), {}, {
      providerAccounts: [account({ provider: 'ollama', apiKey: undefined, name: 'Local' })],
    });
    for (const code of PHASE_CODES) {
      expect(find(report, code)).toMatchObject({ status: 'valid', params: { provider: 'ollama', account: 'Local' } });
    }
  });

  it('uses the active mixed profile when no default task agent is set', () => {
    const report = run(repo(), {}, {
      providerAccounts: [account({})],
      customMixedProfileActive: true,
      customMixedPhaseConfig: phases({
        spec: entry('anthropic'), planning: entry('anthropic'), coding: entry('anthropic'), qa: entry('groq'),
      }),
    });
    expect(find(report, 'credentials.spec')).toMatchObject({ status: 'valid', params: { source: 'mixedProfile' } });
    expect(find(report, 'credentials.qa')).toMatchObject({ status: 'unavailable', params: { provider: 'groq' } });
  });

  it('ignores an inactive mixed profile', () => {
    const report = run(repo(), {}, {
      providerAccounts: [account({})],
      customMixedProfileActive: false,
      customMixedPhaseConfig: phases({ spec: entry('groq'), planning: entry('groq'), coding: entry('groq'), qa: entry('groq') }),
    });
    expect(find(report, 'credentials.qa')).toMatchObject({ status: 'valid', params: { source: 'legacy' } });
  });

  it('honours the priority order', () => {
    const report = run(repo(), {}, {
      providerAccounts: [account({ id: 'one', name: 'One' }), account({ id: 'two', name: 'Two' })],
      globalPriorityOrder: ['two', 'one'],
    });
    expect(find(report, 'credentials.spec').params).toMatchObject({ account: 'Two' });
  });

  it('reports every phase as missing when there are no settings', () => {
    const report = run(repo(), {}, 'none');
    for (const code of PHASE_CODES) {
      expect(find(report, code)).toMatchObject({
        status: 'unavailable', blocking: true, fixAction: { kind: 'app', section: 'accounts' },
      });
    }
  });

  it('ignores malformed provider accounts', () => {
    const report = run(repo(), {}, {
      providerAccounts: [null, { id: 'bad', provider: 42 }, account({})] as unknown as ProviderAccount[],
    });
    expect(find(report, 'credentials.spec').status).toBe('valid');
  });

  it('always reports remote verification as unverified and non-blocking', () => {
    for (const report of [run(repo()), run(tempDir(), {}, 'none')]) {
      expect(find(report, 'credentials.remote')).toMatchObject({
        status: 'unverified', blocking: false, messageKey: 'remoteNotVerified',
      });
    }
  });
});

describe('runProjectReadiness: sandbox', () => {
  it('is not applicable when the sandbox is off', () => {
    expect(find(run(repo()), 'sandbox.mode')).toMatchObject({ status: 'not_applicable', blocking: false, messageKey: 'sandboxOff' });
  });

  it('is valid when the tool is available', () => {
    const check = find(run(repo(), { bashSandbox: 'home-hidden' }), 'sandbox.mode');
    expect(check).toMatchObject({ status: 'valid', messageKey: 'sandboxActive', params: { mode: 'home-hidden', tool: 'bwrap' } });
  });

  it('reports a missing tool with a Project > Security fix', () => {
    const check = find(run(repo(), { bashSandbox: 'home-hidden' }, ANTHROPIC_SETTINGS, { findTool: () => null }), 'sandbox.mode');
    expect(check).toMatchObject({
      status: 'unavailable', blocking: true, messageKey: 'sandboxUnavailable', guidanceKey: 'sandboxToolMissing',
      params: { mode: 'home-hidden', tool: 'bwrap', installHint: 'bubblewrap', reason: 'tool-missing' },
      fixAction: { kind: 'project', section: 'security' },
    });
  });

  it('reports a mode this OS does not support', () => {
    const check = find(run(repo(), { bashSandbox: 'restricted-rights' }), 'sandbox.mode');
    expect(check).toMatchObject({
      status: 'unavailable', blocking: true, guidanceKey: 'sandboxModeUnsupported',
      params: { reason: 'mode-unsupported' }, fixAction: { kind: 'project', section: 'security' },
    });
  });
});

describe('runProjectReadiness: report', () => {
  it('scopes each report to its own project', () => {
    const good = repo();
    const bad = repo({ commit: false });
    const goodReport = run(good);
    const badReport = run(bad, { mainBranch: 'develop' });
    expect(goodReport.projectId).toBe(`project-${path.basename(good)}`);
    expect(badReport.projectId).toBe(`project-${path.basename(bad)}`);
    expect(find(goodReport, 'git.commit').status).toBe('valid');
    expect(find(badReport, 'git.commit').status).toBe('unavailable');
    expect(find(badReport, 'git.base_ref').params).toMatchObject({ base: 'develop' });
    expect(goodReport.ready).toBe(true);
    expect(badReport.ready).toBe(false);
  });

  it('never copies secrets into the report', () => {
    const json = JSON.stringify(run(repo(), { bashSandbox: 'home-hidden' }));
    expect(json).not.toContain(API_KEY);
    expect(json).not.toContain(BASE_URL);
    expect(json).not.toContain('SECRET');
  });

  it('stamps the version and check time', () => {
    const report = run(repo());
    expect(report.version).toBe(1);
    expect(report.checkedAt).toBe(42);
    expect(report.checks.map((c) => c.code)).toEqual([
      'git.repository', 'git.commit', 'git.base_ref', ...PHASE_CODES, 'credentials.remote', 'sandbox.mode',
    ]);
  });
});

/** zeenha fork: compare real verification and PR trees, and inspect what actually reached origin. */
import { generateText } from 'ai';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CreatePRVerificationReason } from '../../../../../shared/types/task';
import {
  computeVerificationConfigFingerprint,
  createEvidenceRecordingGate,
  type EvidenceReadResult,
  readVerificationEvidence,
  VERIFICATION_EVIDENCE_FILE,
  type VerificationEvidenceRecord,
} from '../../../orchestration/verification-evidence';
import { readTaskHead } from '../../../orchestration/verification-facts';
import { runVerifyGate } from '../../../orchestration/verify-gate';
import { prepareBranch, pushBranch, refreshBranchOntoBase } from '../pr-creator';

vi.mock('../../../../env-utils', () => ({
  getAugmentedEnv: () => ({
    ...process.env,
    LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'commit.gpgsign',
    GIT_CONFIG_VALUE_0: 'false',
  }),
}));
vi.mock('../../../client/factory', () => ({
  createSimpleClient: vi.fn(async () => ({ model: {}, systemPrompt: '' })),
}));
vi.mock('ai', () => ({ generateText: vi.fn() }));
const warn = vi.hoisted(() => vi.fn());
vi.mock('../../../../log-port', () => ({
  appLogPort: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), log: vi.fn() },
}));

const specId = '001-x';
const branch = `auto-claude/${specId}`;
const taskRef = `refs/heads/${branch}`;
const baseBranch = 'main';
const commands = ['node -e "process.exitCode = 0"'];
const fingerprint = (checks = commands) => computeVerificationConfigFingerprint({ commands: checks, baseBranch });
const ai = vi.mocked(generateText);
const body = '## Summary\n- Verified task work';
const GIT_TIMEOUT_MS = 60_000;

let root: string;
let worktree: string;
let collaborator: string;
let specDir: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.email=t@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();

function commitFile(cwd: string, file: string, content: string, message: string): string {
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function landOnMain(): string {
  const sha = commitFile(collaborator, 'base.txt', 'new base content\n', 'advance base');
  git(collaborator, 'push', '-q', 'origin', baseBranch);
  return sha;
}

const remoteTip = (cwd = collaborator) => git(cwd, 'ls-remote', 'origin', taskRef).split('\t')[0];
const treeOf = (commit: string) => git(worktree, 'rev-parse', `${commit}^{tree}`);

function breakFetch(): void {
  // Keep a working push URL so the absence of a push is not explained by an unreachable destination.
  git(worktree, 'remote', 'set-url', '--push', 'origin', join(root, 'origin.git'));
  git(worktree, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
}

async function readPassedEvidence() {
  const evidence = await readVerificationEvidence(specDir);
  if (evidence.kind !== 'ok' || evidence.record.state !== 'passed') {
    throw new Error(`Expected a passed verification record, got ${evidence.kind === 'ok' ? evidence.record.state : evidence.kind}`);
  }
  return { kind: 'ok' as const, record: evidence.record };
}

async function writeEvidence(baseMode: 'fresh_contained' | 'fresh_merged' | 'local_contained') {
  const fresh = baseMode !== 'local_contained';
  if (fresh) git(worktree, 'fetch', '-q', 'origin', baseBranch);
  const baseRef = fresh ? `refs/remotes/origin/${baseBranch}` : `refs/heads/${baseBranch}`;
  const baseCommit = git(worktree, 'rev-parse', baseRef);
  const taskHead = git(worktree, 'rev-parse', 'HEAD');
  let testedTree = treeOf(taskHead);
  if (baseMode === 'fresh_merged') {
    const scratch = join(root, 'verification-snapshot');
    git(worktree, 'worktree', 'add', '-q', '--detach', scratch, taskHead);
    try {
      git(scratch, 'merge', '--no-commit', '--no-ff', baseCommit);
      testedTree = git(scratch, 'write-tree');
    } finally {
      git(worktree, 'worktree', 'remove', '--force', scratch);
    }
  }
  const now = new Date().toISOString();
  const record = {
    schemaVersion: 1,
    state: 'passed',
    runId: randomUUID(),
    startedAt: now,
    finishedAt: now,
    configFingerprint: fingerprint(),
    commandCount: commands.length,
    taskHead,
    testedTree,
    baseRef,
    baseCommit,
    fetchSucceeded: fresh,
    snapshot: true,
    dirtyAtRun: false,
    baseMode,
    fallbackReason: fresh ? null : 'fetch_failed',
  } satisfies VerificationEvidenceRecord;
  writeFileSync(join(specDir, VERIFICATION_EVIDENCE_FILE), JSON.stringify(record));
  return readPassedEvidence();
}

const configured = (evidence: EvidenceReadResult, checks = commands) => ({
  configured: true as const,
  evidence,
  configFingerprint: fingerprint(checks),
});

type Verification = Parameters<typeof prepareBranch>[0]['verification'];
const prepare = (verification: Verification, title?: string) => prepareBranch({
  projectDir: worktree,
  worktreePath: worktree,
  specId,
  branchName: branch,
  baseBranch,
  title,
  gitPath: 'git',
  verification,
});

function expectRefusal(result: Awaited<ReturnType<typeof prepare>>, reason: CreatePRVerificationReason) {
  expect(result).toMatchObject({
    ok: false,
    result: {
      errorCode: reason === 'base_unavailable' ? 'VERIFICATION_UNAVAILABLE' : 'VERIFICATION_MISMATCH',
      verification: { reason },
    },
  });
  expect(remoteTip()).toBe('');
  expect(ai).not.toHaveBeenCalled();
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pr-verification-')));
  collaborator = join(root, 'collaborator');
  worktree = join(root, 'worktree');
  specDir = join(worktree, '.auto-claude', 'specs', specId);
  git(root, 'init', '-q', '--bare', '-b', baseBranch, 'origin.git');
  git(root, 'clone', '-q', 'origin.git', 'collaborator');
  git(collaborator, 'checkout', '-q', '-b', baseBranch);
  commitFile(collaborator, '.gitignore', '.auto-claude/\n', 'base');
  git(collaborator, 'push', '-q', 'origin', baseBranch);

  git(root, 'clone', '-q', 'origin.git', 'worktree');
  git(worktree, 'checkout', '-q', '-b', branch, `origin/${baseBranch}`);
  commitFile(worktree, 'task.txt', 'task content\n', 'task work');
  mkdirSync(specDir, { recursive: true });
  ai.mockReset().mockImplementation(async () => ({ text: body }) as Awaited<ReturnType<typeof generateText>>);
  warn.mockClear();
}, GIT_TIMEOUT_MS);

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('Create PR verification (real git)', { timeout: GIT_TIMEOUT_MS }, () => {
  it('pushes the candidate tested with the fresh base already contained', async () => {
    const evidence = await writeEvidence('fresh_contained');
    const candidateCommit = git(worktree, 'rev-parse', 'HEAD');

    expect(await prepare(configured(evidence), 'feat: task')).toMatchObject({ ok: true });
    expect(remoteTip()).toBe(candidateCommit);
    expect(treeOf(remoteTip())).toBe(evidence.record.testedTree);
  });

  it('authorizes a new merge commit whose tree matches the tested merge tree', async () => {
    const baseCommit = landOnMain();
    const evidence = await writeEvidence('fresh_merged');

    expect(await prepare(configured(evidence), 'feat: task')).toMatchObject({ ok: true });

    const candidateCommit = git(worktree, 'rev-parse', 'HEAD');
    expect(candidateCommit).not.toBe(evidence.record.taskHead);
    expect(candidateCommit).not.toBe(evidence.record.baseCommit);
    expect(git(worktree, 'rev-parse', 'HEAD^1')).toBe(evidence.record.taskHead);
    expect(git(worktree, 'rev-parse', 'HEAD^2')).toBe(baseCommit);
    expect(treeOf(candidateCommit)).toBe(evidence.record.testedTree);
    expect(remoteTip()).toBe(candidateCommit);
    expect(treeOf(remoteTip())).toBe(evidence.record.testedTree);
  });

  it('refuses a base that advanced since verification but keeps the local merge', async () => {
    const evidence = await writeEvidence('fresh_contained');
    const newBase = landOnMain();

    expectRefusal(await prepare(configured(evidence)), 'base_changed');

    expect(git(worktree, 'rev-parse', 'HEAD^1')).toBe(evidence.record.taskHead);
    expect(git(worktree, 'rev-parse', 'HEAD^2')).toBe(newBase);
    expect(git(worktree, 'show', `${taskRef}:task.txt`)).toBe('task content');
    expect(git(worktree, 'status', '--porcelain')).toBe('');
  });

  it('refuses when fetching the fresh base fails even though the push URL works', async () => {
    const evidence = await writeEvidence('fresh_contained');
    breakFetch();

    expectRefusal(await prepare(configured(evidence)), 'base_unavailable');
    expect(git(worktree, 'rev-parse', taskRef)).toBe(evidence.record.taskHead);
  });

  it('commits an uncommitted late edit but refuses to push its untested tree', async () => {
    const evidence = await writeEvidence('fresh_contained');
    writeFileSync(join(worktree, 'task.txt'), 'late edit\n');

    expectRefusal(await prepare(configured(evidence)), 'tree_changed');

    expect(git(worktree, 'rev-parse', `${taskRef}^`)).toBe(evidence.record.taskHead);
    expect(git(worktree, 'show', `${taskRef}:task.txt`)).toBe('late edit');
    expect(git(worktree, 'status', '--porcelain')).toBe('');
  });

  it('refuses when the evidence file is missing', async () => {
    const evidence = await readVerificationEvidence(specDir);
    expectRefusal(await prepare(configured(evidence)), 'record_missing');
  });

  it('refuses a passed record that tested against the local fallback base', async () => {
    const evidence = await writeEvidence('local_contained');
    expectRefusal(await prepare(configured(evidence)), 'record_fallback');
  });

  it('refuses when the configured commands differ from the recorded commands', async () => {
    const evidence = await writeEvidence('fresh_contained');
    expectRefusal(await prepare(configured(evidence, ['node -e "process.exitCode = 1"'])), 'config_changed');
  });

  it.each([
    { mode: 'verification omitted', verification: undefined },
    { mode: 'checks explicitly unconfigured', verification: { configured: false as const } },
  ])('still pushes after a failed base fetch with $mode', async ({ verification }) => {
    const candidateCommit = git(worktree, 'rev-parse', 'HEAD');
    breakFetch();

    expect(await prepare(verification, 'feat: task')).toMatchObject({ ok: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not fetch origin/main'));
    expect(remoteTip()).toBe(candidateCommit);
  });

  it('marks a push failure when checks are explicitly unconfigured', async () => {
    git(worktree, 'remote', 'set-url', '--push', 'origin', join(root, 'missing.git'));

    expect(await prepare({ configured: false }, 'feat: task')).toMatchObject({
      ok: false,
      result: { errorCode: 'PUSH_FAILED', automatedChecksConfigured: false },
    });
    expect(remoteTip()).toBe('');
    expect(ai).not.toHaveBeenCalled();
  });

  it('pushes the pinned candidate even if the local branch moves during title generation', async () => {
    const evidence = await writeEvidence('fresh_contained');
    const candidateCommit = git(worktree, 'rev-parse', 'HEAD');
    const title = 'feat: verified task';
    let extraCommit: string | undefined;
    ai.mockImplementationOnce(async () => {
      extraCommit = commitFile(worktree, 'extra.txt', 'untested work\n', 'unverified follow-up');
      return { text: title } as Awaited<ReturnType<typeof generateText>>;
    });

    expect(await prepare(configured(evidence))).toMatchObject({ ok: true, title, body });

    const remoteSha = remoteTip(worktree);
    expect(ai).toHaveBeenCalledTimes(2);
    expect(remoteSha).toBe(candidateCommit);
    expect(treeOf(remoteSha)).toBe(evidence.record.testedTree);
    expect(git(worktree, 'rev-parse', taskRef)).toBe(extraCommit);
    expect(git(worktree, 'rev-list', `${remoteSha}..${taskRef}`)).toBe(extraCommit);
  });

  it('rejects an invalid source SHA before invoking git push', async () => {
    const trace = join(root, 'git-trace');
    writeFileSync(trace, '');
    vi.stubEnv('GIT_TRACE', trace);

    expect(await pushBranch(worktree, 'git', branch, 'HEAD')).toContain('not a full commit SHA');
    expect(readFileSync(trace, 'utf-8')).toBe('');
    expect(remoteTip()).toBe('');
  });

  it('authorizes the exact merged tree tested and recorded by the verification gate', async () => {
    // zeenha fork: the gate's merge subprocess reads process.env, not the mocked
    // getAugmentedEnv, so CI runners without a global Git identity fail the merge
    // and fall back to 'unmerged'. Supply identity the way verify-gate-fixture.ts does.
    vi.stubEnv('GIT_CONFIG_COUNT', '2');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'user.name');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'Test');
    vi.stubEnv('GIT_CONFIG_KEY_1', 'user.email');
    vi.stubEnv('GIT_CONFIG_VALUE_1', 't@example.com');
    const baseCommit = landOnMain();
    const taskHead = git(worktree, 'rev-parse', 'HEAD');
    const log = vi.fn();
    const recordGate = createEvidenceRecordingGate(
      (signal) => runVerifyGate({
        worktreePath: worktree,
        projectPath: collaborator,
        baseBranch,
        commands,
        signal,
        waitForLoad: async () => 'quiet',
      }),
      {
        specDirs: [specDir],
        configFingerprint: fingerprint(),
        commandCount: commands.length,
        readTaskHead: () => readTaskHead(worktree),
        log,
      },
    );

    expect(await recordGate()).toMatchObject({ status: 'passed' });
    expect(log).not.toHaveBeenCalled();
    const evidence = await readPassedEvidence();
    expect(evidence.record).toMatchObject({ baseMode: 'fresh_merged', baseCommit, taskHead });
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(taskHead);

    expect(await refreshBranchOntoBase(worktree, 'git', baseBranch)).toEqual({ status: 'merged', baseCommit });
    const candidateCommit = git(worktree, 'rev-parse', 'HEAD');
    expect(treeOf(candidateCommit)).toBe(evidence.record.testedTree);
    expect(await prepare(configured(evidence), 'feat: task')).toMatchObject({ ok: true });
    expect(remoteTip()).toBe(candidateCommit);
  });
});

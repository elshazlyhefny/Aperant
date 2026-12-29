/**
 * zeenha fork: run the project's own checks after QA approves.
 *
 * QA approval used to be only what the reviewer LLM wrote, and typecheck and
 * test breakages reached trunk behind first-time approvals. This gate runs the
 * commands a repository lists in `.aperant.json` `verifyCommands` against the
 * task's committed work merged with the latest base branch, so a task that
 * passes alone but breaks once combined with newer trunk commits is caught here,
 * not after merge. A failure turns the approval into a rejection and writes a
 * QA_FIX_REQUEST.md for the existing fixer loop.
 *
 * The gate also runs before each review, so broken work never costs a reviewer
 * session and the reviewer need not run the same commands. The approval is still
 * gated, but only repeats the commands when something changed (canReuse).
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { VerificationBaseMode, VerificationFallbackReason } from '../../../shared/types/verification-evidence';
import { isWindows, killProcessGracefully } from '../../platform';
import { getIsolatedGitEnv } from '../../utils/git-env';
import { buildChildEnv } from '../security/child-env';
import { linkWorktreeDependencies } from '../worktree/worktree-dependency-links';
import { waitForHostLoad } from './host-load';
import { computeVerificationConfigFingerprint } from './verification-evidence';

/** Per-command limit. A full test suite on a loaded laptop can take a while. */
const DEFAULT_COMMAND_TIMEOUT_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 2 * 60 * 1000;
const GIT_TIMEOUT_MS = 60 * 1000;
export const OUTPUT_TAIL_CHARS = 4000;
/** Set for every verify command: the base commit the task is checked against. */
export const VERIFY_BASE_COMMIT_ENV = 'APERANT_BASE_COMMIT';
/** Output kept in memory while a command runs; only the tail is reported. */
const OUTPUT_BUFFER_CHARS = 64 * 1024;

/** zeenha fork: pin the check to the candidate tree and base we actually used. */
export interface VerifyGateFacts {
  taskHead: string | null;
  testedTree: string | null;
  /** Fully qualified ref, so readers can resolve the same ref unambiguously. */
  baseRef: string | null;
  baseCommit: string | null;
  fetchSucceeded: boolean;
  fetchedCommit: string | null;
  baseMode: VerificationBaseMode;
  fallbackReason: VerificationFallbackReason | null;
  dirtyAtRun: boolean | null;
  snapshot: boolean;
}

export type VerifyGateResult =
  | { status: 'skipped' }
  | {
      status: 'passed';
      /** The ref the work was verified against (merged or already contained), or null. */
      base: string | null;
      baseMerged: boolean;
      notes: string[];
      facts: VerifyGateFacts;
      /** What passed. Absent means unknown, so the result is never reused. */
      commands?: readonly string[];
    }
  | {
      status: 'failed';
      reason: 'command_failed';
      command: string;
      outputTail: string;
      failedCommandIndex: number;
      timedOut: boolean;
      aborted: boolean;
      base: string | null;
      baseMerged: boolean;
      notes: string[];
      facts: VerifyGateFacts;
    }
  | {
      status: 'failed';
      reason: 'base_conflict';
      files: string[];
      base: string;
      notes: string[];
      facts: VerifyGateFacts;
    };

export type VerifyGateFailure = Extract<VerifyGateResult, { status: 'failed' }>;

/** zeenha fork: how one gate run relates to the review around it. */
export interface VerifyGateRun {
  /** Nobody has approved this work yet, so a pass must not be recorded as evidence. */
  beforeReview?: boolean;
  /** The previous result of this QA run. Its commands are not repeated when canReuse() holds. */
  reuse?: VerifyGateResult;
}

export type VerifyGate = (signal?: AbortSignal, run?: VerifyGateRun) => Promise<VerifyGateResult>;

export interface VerifyGateOptions {
  /** The task's worktree (its HEAD is the work being verified). */
  worktreePath: string;
  /** The main checkout, the source of linked dependencies. */
  projectPath: string;
  baseBranch: string;
  commands: readonly string[] | undefined;
  /** Per-command timeout. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** See VerifyGateRun.reuse. */
  reuse?: VerifyGateResult;
  /** Environment for the commands. Default: the process env without credentials. */
  env?: NodeJS.ProcessEnv;
  /** Injected by tests. */
  waitForLoad?: (signal?: AbortSignal) => Promise<unknown>;
}

// =============================================================================
// Process helpers
// =============================================================================

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function git(
  args: string[],
  cwd: string,
  timeoutMs = GIT_TIMEOUT_MS,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, env: { ...getIsolatedGitEnv(), ...extraEnv }, timeout: timeoutMs, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

function killTree(child: ChildProcess): void {
  // The command runs in its own process group on Linux and macOS, so the whole
  // tree (npm → vitest → workers) goes, not only the shell.
  if (!isWindows() && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // Group already gone; fall through to the single-process kill.
    }
  }
  killProcessGracefully(child);
}

interface CommandResult {
  exitCode: number;
  output: string;
  timedOut: boolean;
}

/** Run one command through the platform's default shell (sh, or cmd.exe on Windows). */
function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Not on Windows, where detached opens a console window.
      detached: !isWindows(),
    });

    const append = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.length > OUTPUT_BUFFER_CHARS) output = output.slice(-OUTPUT_BUFFER_CHARS);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const onAbort = () => killTree(child);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, output, timedOut });
    };
    child.on('error', (err) => {
      append(Buffer.from(`\n${err.message}\n`));
      finish(1);
    });
    child.on('close', (code) => finish(!timedOut && typeof code === 'number' ? code : 1));
  });
}

// =============================================================================
// Gate
// =============================================================================

async function revParse(cwd: string, revision: string): Promise<string | null> {
  const result = await git(['rev-parse', '--verify', '--quiet', revision], cwd);
  return result.ok ? result.stdout.trim() || null : null;
}

async function runCommands(
  cwd: string,
  options: VerifyGateOptions,
  context: { base: string | null; baseMerged: boolean; notes: string[]; facts: VerifyGateFacts },
): Promise<VerifyGateResult> {
  const { commands = [], signal, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = options;
  // zeenha fork: a command that checks only the files a task changed needs to know
  // what it changed them against. This is the exact base commit merged in here,
  // which the local base branch name may not point at.
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? buildChildEnv(process.env)),
    ...(context.facts.baseCommit ? { [VERIFY_BASE_COMMIT_ENV]: context.facts.baseCommit } : {}),
  };
  await (options.waitForLoad ?? ((s) => waitForHostLoad({ signal: s })))(signal);

  for (const [failedCommandIndex, command] of commands.entries()) {
    // The load wait can return on abort. Don't spawn a command whose abort
    // listener would be registered after the signal has already fired.
    if (signal?.aborted) {
      return {
        status: 'failed', reason: 'command_failed', command, failedCommandIndex,
        outputTail: '', timedOut: false, aborted: true, ...context,
      };
    }
    const result = await runShellCommand(command, cwd, timeoutMs, env, signal);
    const aborted = signal?.aborted ?? false;
    if (aborted || result.exitCode !== 0) {
      let outputTail = result.output.slice(-OUTPUT_TAIL_CHARS);
      if (result.timedOut) {
        outputTail += `\n[verify gate: timed out after ${Math.round(timeoutMs / 60000)} min]`;
      }
      return {
        status: 'failed', reason: 'command_failed', command, failedCommandIndex,
        outputTail, timedOut: result.timedOut, aborted, ...context,
      };
    }
  }
  return { status: 'passed', ...context, commands };
}

/** Committed work, tested in a snapshot against a base that had just been fetched. */
export function isFreshSnapshot(facts: Omit<VerifyGateFacts, 'taskHead' | 'baseRef' | 'fetchedCommit'>): boolean {
  return facts.fetchSucceeded === true &&
    (facts.baseMode === 'fresh_merged' || facts.baseMode === 'fresh_contained') &&
    facts.fallbackReason === null &&
    facts.snapshot === true &&
    facts.dirtyAtRun === false &&
    facts.testedTree !== null &&
    facts.baseCommit !== null;
}

/**
 * zeenha fork: whether an earlier pass still proves the work in `facts`, which
 * this run has just fetched and merged itself. Any doubt means run the commands.
 */
function canReuse(
  earlier: VerifyGateResult | undefined,
  facts: VerifyGateFacts,
  { commands, baseBranch }: VerifyGateOptions,
): boolean {
  return earlier?.status === 'passed' &&
    earlier.commands !== undefined &&
    isFreshSnapshot(earlier.facts) &&
    isFreshSnapshot(facts) &&
    // The commands may read history (merge-base), so the same tree on another commit is not enough.
    facts.taskHead !== null &&
    earlier.facts.taskHead === facts.taskHead &&
    earlier.facts.testedTree === facts.testedTree &&
    earlier.facts.baseRef === facts.baseRef &&
    earlier.facts.baseCommit === facts.baseCommit &&
    computeVerificationConfigFingerprint({ commands: earlier.commands, baseBranch }) ===
      computeVerificationConfigFingerprint({ commands, baseBranch });
}

async function removeSnapshot(tempDir: string, worktreePath: string, linked: string[]): Promise<void> {
  try {
    // Remove dependency links first, so deletion cannot follow them into the main checkout.
    for (const relPath of linked) {
      rmSync(join(tempDir, relPath), { force: true });
    }
  } finally {
    await git(['worktree', 'remove', '--force', tempDir], worktreePath);
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } finally {
      await git(['worktree', 'prune'], worktreePath);
    }
  }
}

/** Verify the task's committed work against the latest available base branch. */
export async function runVerifyGate(options: VerifyGateOptions): Promise<VerifyGateResult> {
  const commands = (options.commands ?? []).filter((c) => c.trim() !== '');
  if (commands.length === 0) return { status: 'skipped' };
  const opts = { ...options, commands };
  const { worktreePath, projectPath, baseBranch } = opts;
  const notes: string[] = [];

  const taskHead = await revParse(worktreePath, 'HEAD^{commit}');
  const status = await git(
    ['status', '--porcelain', '--untracked-files=normal', '--', '.', ':(exclude).auto-claude'],
    worktreePath,
    GIT_TIMEOUT_MS,
    { GIT_OPTIONAL_LOCKS: '0' },
  );
  const dirtyAtRun = status.ok ? status.stdout.trim() !== '' : null;
  if (dirtyAtRun) notes.push('Uncommitted changes in the task worktree were not part of this check.');

  const { ok: fetchSucceeded } = await git(['fetch', 'origin', baseBranch], worktreePath, FETCH_TIMEOUT_MS);
  const fetchedCommit = fetchSucceeded ? await revParse(worktreePath, 'FETCH_HEAD^{commit}') : null;
  const remoteRef = `refs/remotes/origin/${baseBranch}`;
  const localRef = `refs/heads/${baseBranch}`;
  const remoteCommit = await revParse(worktreePath, `${remoteRef}^{commit}`);
  const baseCommit = remoteCommit ?? await revParse(worktreePath, `${localRef}^{commit}`);
  const baseRef = remoteCommit ? remoteRef : baseCommit ? localRef : null;
  const base = remoteCommit ? `origin/${baseBranch}` : baseCommit ? baseBranch : null;
  const fresh = fetchSucceeded && baseRef === remoteRef && fetchedCommit !== null && baseCommit === fetchedCommit;

  if (!fetchSucceeded) notes.push(`Could not fetch origin/${baseBranch}; using the local ref if available.`);
  if (!baseCommit) notes.push(`Base branch ${baseBranch} not found; checking the task branch without merging it.`);
  const facts: VerifyGateFacts = {
    taskHead,
    testedTree: null,
    baseRef,
    baseCommit,
    fetchSucceeded,
    fetchedCommit,
    baseMode: 'unmerged',
    fallbackReason: !baseCommit ? 'base_missing' : !fetchSucceeded ? 'fetch_failed' : fresh ? null : 'fetched_ref_mismatch',
    dirtyAtRun,
    snapshot: false,
  };

  // zeenha fork: test committed snapshots even when the base is already contained
  // or missing. Dependencies installed only in the live task worktree must be
  // declared in .aperant.json linkDependencies and available in the main checkout.
  // Relative paths outside the repository resolve from the temp directory, as on
  // the merged path before this change.
  const snapshotHead = taskHead ?? 'HEAD';
  while (true) {
    let tempDir: string;
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'aperant-verify-'));
    } catch {
      break;
    }

    let linked: string[] = [];
    try {
      const added = await git(['worktree', 'add', '--detach', tempDir, snapshotHead], worktreePath);
      if (!added.ok) break;
      facts.snapshot = true;

      if (base !== null && baseCommit !== null && facts.fallbackReason !== 'merge_failed') {
        // Use the resolved SHAs: another task's fetch can move the shared base ref.
        // If the task HEAD could not be read, check the detached snapshot's HEAD.
        const contained = await git(['merge-base', '--is-ancestor', baseCommit, snapshotHead], tempDir);
        if (contained.ok) {
          facts.baseMode = fresh ? 'fresh_contained' : 'local_contained';
        } else {
          facts.baseMode = fresh ? 'fresh_merged' : 'local_merged';
          const merged = await git(['merge', '--no-commit', '--no-ff', baseCommit], tempDir);
          if (!merged.ok) {
            const conflicts = await git(['diff', '--name-only', '--diff-filter=U'], tempDir);
            const files = conflicts.stdout.split('\n').map((f) => f.trim()).filter(Boolean);
            if (files.length > 0) return { status: 'failed', reason: 'base_conflict', files, base, notes, facts };

            notes.push(`Could not merge ${base} (${merged.stderr.trim() || 'unknown error'}); checking the task branch without merging.`);
            facts.baseMode = 'unmerged';
            facts.fallbackReason = 'merge_failed';
            // Do not run checks in a snapshot a failed merge might have modified.
            continue;
          }
          const tree = await git(['write-tree'], tempDir);
          facts.testedTree = tree.ok ? tree.stdout.trim() || null : null;
        }
      }
      if (facts.baseMode === 'unmerged' || facts.baseMode.endsWith('_contained')) {
        facts.testedTree = await revParse(tempDir, `${snapshotHead}^{tree}`);
      }

      if (!opts.signal?.aborted && canReuse(opts.reuse, facts, opts)) {
        notes.push('The work, the base and the commands have not changed since they last passed, so they were not run again.');
        return { status: 'passed', base, baseMerged: true, notes, facts, commands };
      }

      linked = await linkWorktreeDependencies(projectPath, tempDir);
      return await runCommands(tempDir, opts, { base, baseMerged: facts.baseMode !== 'unmerged', notes, facts });
    } finally {
      await removeSnapshot(tempDir, worktreePath, linked);
    }
  }

  // Snapshot creation failure outranks the other fallback reasons. The dirty
  // note must not claim the edits were excluded when we use the live worktree.
  if (dirtyAtRun) notes.shift();
  notes.push('Could not create a temporary worktree; checking the live task worktree without merging the base.');
  facts.baseMode = 'unmerged';
  facts.fallbackReason = 'temp_worktree_failed';
  facts.snapshot = false;
  facts.testedTree = null;
  return runCommands(worktreePath, opts, { base, baseMerged: false, notes, facts });
}

// =============================================================================
// Reporting
// =============================================================================

function describeBase(result: VerifyGateFailure): string {
  if (result.reason === 'base_conflict') return `merged with ${result.base}`;
  if (result.base && result.baseMerged) return `with ${result.base} merged in`;
  return 'on the task branch as it is (the latest base could not be merged in for this check)';
}

/** One line for the task log. */
export function describeVerifyGateResult(result: VerifyGateResult): string {
  switch (result.status) {
    case 'skipped':
      return 'Verify gate skipped: the project lists no verifyCommands in .aperant.json.';
    case 'passed':
      return `Verify gate passed${result.base && result.baseMerged ? ` against ${result.base}` : ''}.${
        result.notes.length > 0 ? ` ${result.notes.join(' ')}` : ''
      }`;
    case 'failed':
      return result.reason === 'base_conflict'
        ? `Verify gate failed: the task branch conflicts with ${result.base} in ${result.files.join(', ')}. QA cannot approve this task yet.`
        : `Verify gate failed: \`${result.command}\` did not pass ${describeBase(result)}. QA cannot approve this task yet.`;
  }
}

/** zeenha fork: tells the reviewer what already passed (prompts/qa_reviewer.md 3.1). Undefined when nothing did. */
export function verifyGateReviewerNote(result: VerifyGateResult | undefined): string | undefined {
  if (result?.status !== 'passed' || !result.commands?.length) return undefined;
  const { taskHead, baseCommit, dirtyAtRun } = result.facts;
  const base = result.base && result.baseMerged ? ` with ${result.base} (${baseCommit}) merged in` : '';
  const uncovered = dirtyAtRun === false
    ? ''
    : '\n\nThe worktree may hold uncommitted changes that this check did not cover. If it does, run the commands those changes affect.';
  return (
    `## VERIFY COMMANDS ALREADY PASSED\n\n` +
    `Just before this review the app ran these commands on task commit ${taskHead ?? 'HEAD'}${base}, and all of them passed:\n\n` +
    `${result.commands.map((command) => `- \`${command}\``).join('\n')}\n\n` +
    `Do not run them again, even if the project instructions list them. ` +
    `Record each one as \`PASS (verify gate)\`. Still run any targeted test you need that they do not cover.${uncovered}` +
    `${result.notes.length > 0 ? `\n\nNotes from the check: ${result.notes.join(' ')}` : ''}`
  );
}

/** The issue recorded in qa_signoff / iteration history for a gate failure. */
export function verifyGateIssue(result: VerifyGateFailure): {
  type: 'critical';
  title: string;
  description: string;
  fix_required: string;
} {
  if (result.reason === 'base_conflict') {
    return {
      type: 'critical',
      title: `Verify gate: conflicts with ${result.base}`,
      description: `Merging ${result.base} into the task branch conflicts in: ${result.files.join(', ')}`,
      fix_required: `Merge ${result.base} into the task branch and resolve the conflicts`,
    };
  }
  return {
    type: 'critical',
    title: `Verify gate: ${result.command} failed`,
    description: `\`${result.command}\` failed ${describeBase(result)}`,
    fix_required: `Make \`${result.command}\` pass`,
  };
}

/** A code fence longer than any backtick run in the text, so output cannot close it. */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/** QA_FIX_REQUEST.md text, in the format the reviewer writes (prompts/qa_reviewer.md). */
export function buildVerifyGateFixRequest(result: VerifyGateFailure, date = new Date()): string {
  const header =
    `# QA Fix Request\n\n` +
    `**Status**: REJECTED\n` +
    `**Date**: ${date.toISOString()}\n` +
    `**Source**: Automated verify gate (\`verifyCommands\` in \`.aperant.json\`)\n\n` +
    `The project's own checks did not pass, so QA cannot approve this task yet.\n\n` +
    `## Critical Issues to Fix\n\n`;

  let issue: string;
  if (result.reason === 'base_conflict') {
    const branch = result.base.replace(/^origin\//, '');
    issue =
      `### 1. Task branch conflicts with ${result.base}\n` +
      `**Problem**: ${result.base} has moved on since this task branched, and merging it conflicts.\n` +
      `**Location**: ${result.files.map((f) => `\`${f}\``).join(', ')}\n` +
      `**Required Fix**: Run \`git fetch origin ${branch}\` and \`git merge ${result.base}\` in the task worktree, ` +
      `resolve each conflict keeping the intent of both sides, run the verify commands, and commit the merge.\n` +
      `**Verification**: The verify gate merges ${result.base} again and runs every verify command.\n`;
  } else {
    const fence = fenceFor(result.outputTail);
    issue =
      `### 1. Verify command failed: \`${result.command}\`\n` +
      `**Problem**: \`${result.command}\` exited with an error ${describeBase(result)}.\n` +
      `**Location**: See the output below.\n` +
      `**Required Fix**: Fix the cause in the code so \`${result.command}\` passes. Do not skip, disable or weaken the check.\n` +
      `**Verification**: Run \`${result.command}\` yourself before committing; the verify gate runs every verify command again before the next review.\n\n` +
      `Output (last ${OUTPUT_TAIL_CHARS} characters):\n\n` +
      `${fence}text\n${result.outputTail.trimEnd()}\n${fence}\n`;
  }

  const notes = result.notes.length > 0 ? `\n## Notes\n\n${result.notes.map((n) => `- ${n}`).join('\n')}\n` : '';

  return (
    header +
    issue +
    notes +
    `\n## After Fixes\n\n` +
    `Once fixes are complete:\n` +
    `1. Commit with message: "fix: [description] (qa-requested)"\n` +
    `2. QA will automatically re-run\n` +
    `3. Loop continues until approved\n`
  );
}

export async function writeVerifyGateFixRequest(specDir: string, result: VerifyGateFailure): Promise<void> {
  await writeFile(join(specDir, 'QA_FIX_REQUEST.md'), buildVerifyGateFixRequest(result), 'utf-8');
}

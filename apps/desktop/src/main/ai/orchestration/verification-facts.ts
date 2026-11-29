/** zeenha fork: share strictly read-only QA evidence checks between headless and desktop. */
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { AUTO_BUILD_PATHS } from '../../../shared/constants/config';
import type { TaskVerificationEvidenceView } from '../../../shared/types/verification-evidence';
import { getIsolatedGitEnv } from '../../utils/git-env';
import { readProjectRepoConfig } from '../worktree/project-repo-config';
import {
  classifyVerificationEvidence,
  computeVerificationConfigFingerprint,
  type EvidenceReadResult,
  isSafeEvidenceRef,
  readVerificationEvidence,
  selectEvidenceCopy,
} from './verification-evidence';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5_000;
const MAX_PLAN_BYTES = 1024 * 1024;
const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

type GitRead = { stdout: string } | { missing: true } | null;

async function readGit(cwd: string, args: string[]): Promise<GitRead> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf-8',
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      env: {
        ...getIsolatedGitEnv(),
        GIT_OPTIONAL_LOCKS: '0',
        // Peeling a commit in a partial clone must not fetch missing objects.
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    });
    return { stdout };
  } catch (error) {
    const failure = error as { code?: string | number; killed?: boolean; stdout?: string } | null;
    return failure?.code === 1 && !failure.killed && failure.stdout === '' ? { missing: true } : null;
  }
}

async function readCommit(dir: string, ref: string): Promise<string | null> {
  const result = await readGit(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!result) return null;
  if ('missing' in result) return 'missing';
  const sha = result.stdout.trim();
  return COMMIT_SHA.test(sha) ? sha : null;
}

export async function readTaskHead(dir: string): Promise<string | null> {
  const head = await readCommit(dir, 'HEAD');
  return head === 'missing' ? null : head;
}

interface VerificationFacts {
  taskHead: string | null;
  worktreeDirty: boolean | null;
  /** The recorded base ref's current commit, 'missing' if gone, or null if unknown/unused. */
  baseCommit: string | null;
}

export async function collectVerificationFacts({ taskDir, baseRef }: {
  taskDir: string;
  baseRef: string | null;
}): Promise<VerificationFacts> {
  const [taskHead, status, baseCommit] = await Promise.all([
    readTaskHead(taskDir),
    // Don't start an optional filesystem monitor just to display evidence.
    readGit(taskDir, [
      '-c', 'core.fsmonitor=false', 'status', '--porcelain', '--untracked-files=normal',
      '--', '.', ':(exclude).auto-claude',
    ]),
    baseRef !== null && isSafeEvidenceRef(baseRef) ? readCommit(taskDir, baseRef) : null,
  ]);
  return {
    taskHead,
    worktreeDirty: status && 'stdout' in status ? status.stdout.length !== 0 : null,
    baseCommit,
  };
}

/** Undefined means no plan exists; only then may the caller try another copy. */
async function readLegacySignoff(specDir: string): Promise<boolean | undefined> {
  const file = join(specDir, AUTO_BUILD_PATHS.IMPLEMENTATION_PLAN);
  const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!entry) return undefined;
  if (!entry.isFile() || entry.size > MAX_PLAN_BYTES) return false;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > MAX_PLAN_BYTES ||
        (!constants.O_NOFOLLOW && (opened.dev !== entry.dev || opened.ino !== entry.ino))) {
      return false;
    }
    // Cap the actual read too, in case the file grows after stat.
    const buffer = Buffer.alloc(MAX_PLAN_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_PLAN_BYTES) return false;
    try {
      const plan = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))) as
        { qa_signoff?: { status?: string } } | null;
      return plan?.qa_signoff?.status === 'approved';
    } catch {
      return false;
    }
  } finally {
    await handle.close();
  }
}

export async function resolveVerificationView({ worktreeSpecDir, mainSpecDir, taskDir, projectPath, baseBranch }: {
  worktreeSpecDir?: string;
  mainSpecDir: string;
  taskDir: string;
  projectPath: string;
  baseBranch: string;
}): Promise<TaskVerificationEvidenceView> {
  try {
    const [worktree, main] = await Promise.all([
      worktreeSpecDir === undefined
        ? ({ kind: 'missing' } satisfies EvidenceReadResult)
        : readVerificationEvidence(worktreeSpecDir),
      readVerificationEvidence(mainSpecDir),
    ]);
    const read = selectEvidenceCopy(worktree, main);
    const baseRef = read.kind === 'ok' && 'baseRef' in read.record ? read.record.baseRef : null;
    const facts = await collectVerificationFacts({ taskDir, baseRef });
    const { verifyCommands } = readProjectRepoConfig(projectPath);
    const configFingerprint = computeVerificationConfigFingerprint({ commands: verifyCommands, baseBranch });
    const worktreeSignoff = worktreeSpecDir === undefined ? undefined : await readLegacySignoff(worktreeSpecDir);
    const legacySignoff = worktreeSignoff ?? await readLegacySignoff(mainSpecDir) ?? false;
    return classifyVerificationEvidence(read, { ...facts, configFingerprint }, { legacySignoff });
  } catch {
    return { state: 'unavailable', reason: 'unknown' };
  }
}

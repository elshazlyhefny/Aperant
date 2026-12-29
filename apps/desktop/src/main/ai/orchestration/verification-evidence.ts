/** zeenha fork: persist observational QA evidence without changing gate verdicts. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  type TaskVerificationEvidenceView,
  VERIFICATION_BASE_MODES,
  VERIFICATION_EVIDENCE_SCHEMA_VERSION,
  VERIFICATION_FAILURE_KINDS,
  VERIFICATION_FALLBACK_REASONS,
  type VerificationBaseMode,
} from '../../../shared/types/verification-evidence';
import type { VerifyGate, VerifyGateResult } from './verify-gate';

export const VERIFICATION_EVIDENCE_FILE = 'verification_evidence.json';
const MAX_FILE_BYTES = 16 * 1024;
const WRITE_WARNING = 'Could not record verification evidence.';

export function isSafeEvidenceRef(ref: string): boolean {
  const prefix = /^refs\/(heads|remotes\/origin)\//.exec(ref)?.[0];
  if (!prefix) return false;
  const name = ref.slice(prefix.length);
  return name.length >= 1 && name.length <= 200 &&
    !/[\s\p{Cc}~^:?*[\\]/u.test(name) && !name.includes('..') &&
    !name.split('/').some((component) => component.startsWith('-')) &&
    !name.endsWith('/') && !name.endsWith('.lock');
}

function isFreshBase(mode: VerificationBaseMode): boolean {
  return mode === 'fresh_merged' || mode === 'fresh_contained';
}

const sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
const timestamp = z.iso.datetime({ precision: 3 });
const commonFields = {
  schemaVersion: z.literal(VERIFICATION_EVIDENCE_SCHEMA_VERSION),
  runId: z.uuidv4(),
  startedAt: timestamp,
  taskHead: sha.nullable(),
  configFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  commandCount: z.int().nonnegative(),
};
const testedFields = {
  testedTree: sha.nullable(),
  baseCommit: sha.nullable(),
  baseRef: z.string().refine(isSafeEvidenceRef).nullable(),
  fetchSucceeded: z.boolean(),
  snapshot: z.boolean(),
  dirtyAtRun: z.boolean().nullable(),
  baseMode: z.enum(VERIFICATION_BASE_MODES),
  fallbackReason: z.enum(VERIFICATION_FALLBACK_REASONS).nullable(),
};

export const verificationEvidenceSchema = z.discriminatedUnion('state', [
  z.strictObject({ ...commonFields, state: z.literal('started') }),
  z.strictObject({ ...commonFields, ...testedFields, state: z.literal('passed'), finishedAt: timestamp }),
  z.strictObject({
    ...commonFields,
    ...testedFields,
    state: z.literal('failed'),
    finishedAt: timestamp,
    failureKind: z.enum(VERIFICATION_FAILURE_KINDS),
    failedCommandIndex: z.int().nonnegative().nullable(),
    conflictedFileCount: z.int().positive().nullable(),
  }),
  z.strictObject({ ...commonFields, state: z.literal('skipped'), finishedAt: timestamp }),
]).superRefine((record, ctx) => {
  if (record.state === 'started' || record.state === 'skipped') return;
  // Unmerged is never fresh, so this also requires a fallback reason for it.
  if ((record.fallbackReason === null) !== (isFreshBase(record.baseMode) && record.snapshot)) {
    ctx.addIssue({ code: 'custom', path: ['fallbackReason'], message: 'Inconsistent fallback reason' });
  }
  if (!record.snapshot && record.testedTree !== null) {
    ctx.addIssue({ code: 'custom', path: ['testedTree'], message: 'Tree requires a snapshot' });
  }
  if ((record.baseRef === null) !== (record.baseCommit === null)) {
    ctx.addIssue({ code: 'custom', path: ['baseCommit'], message: 'Base ref and commit must be paired' });
  }
  if (record.state !== 'failed') return;
  if (record.failureKind === 'base_conflict') {
    if (record.conflictedFileCount === null || record.failedCommandIndex !== null) {
      ctx.addIssue({ code: 'custom', path: ['failureKind'], message: 'Base conflict requires a count and no command index' });
    }
  } else if (record.conflictedFileCount !== null) {
    ctx.addIssue({ code: 'custom', path: ['conflictedFileCount'], message: 'Count requires a base conflict' });
  }
});

export type VerificationEvidenceRecord = z.infer<typeof verificationEvidenceSchema>;
export type EvidenceReadResult =
  | { kind: 'missing' | 'corrupt' | 'unknown_version' }
  | { kind: 'ok'; record: VerificationEvidenceRecord };

export function filterVerifyCommands(commands: readonly string[] | undefined): string[] {
  return (commands ?? []).map((command) => command.trim()).filter(Boolean);
}

// zeenha fork: desktop base resolution ignores .aperant.json's baseBranch while
// headless honours it. Overrides can differ too; a mismatch is config_changed,
// not a claim that the old record is current.
export function computeVerificationConfigFingerprint({ commands, baseBranch }: {
  commands?: readonly string[];
  baseBranch: string;
}): string {
  return createHash('sha256').update(JSON.stringify({
    v: VERIFICATION_EVIDENCE_SCHEMA_VERSION,
    baseBranch,
    commands: filterVerifyCommands(commands),
  })).digest('hex');
}

interface EvidenceWriteResult {
  specDir: string;
  success: boolean;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/** Missing directories are skipped, not created. Results name the resolved dirs we tried. */
export async function writeVerificationEvidence(
  specDirs: readonly (string | undefined)[],
  record: VerificationEvidenceRecord,
): Promise<EvidenceWriteResult[]> {
  const dirs = new Set<string>();
  const results: EvidenceWriteResult[] = [];
  for (const dir of specDirs) {
    if (dir === undefined) continue;
    try {
      dirs.add(path.resolve(dir));
    } catch {
      results.push({ specDir: dir, success: false });
    }
  }

  for (const specDir of dirs) {
    let temporary: string | undefined;
    try {
      const directory = await lstat(specDir).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
      if (!directory) continue;
      if (!directory.isDirectory()) {
        results.push({ specDir, success: false });
        continue;
      }
      // Enforce the same field allowlist on write, including for untyped callers.
      const safeRecord = verificationEvidenceSchema.parse(record);
      const tempPath = path.join(specDir, `.verification_evidence.${randomUUID()}.tmp`);
      const handle = await open(tempPath, 'wx', 0o600);
      temporary = tempPath;
      try {
        await handle.writeFile(JSON.stringify(safeRecord), 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, path.join(specDir, VERIFICATION_EVIDENCE_FILE));
      results.push({ specDir, success: true });
    } catch {
      if (temporary !== undefined) await unlink(temporary).catch(() => {});
      results.push({ specDir, success: false });
    }
  }
  return results;
}

export async function readVerificationEvidence(specDir: string): Promise<EvidenceReadResult> {
  try {
    const file = path.join(specDir, VERIFICATION_EVIDENCE_FILE);
    const entry = await lstat(file);
    if (!entry.isFile() || entry.size > MAX_FILE_BYTES) return { kind: 'corrupt' };
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || (!constants.O_NOFOLLOW && (opened.dev !== entry.dev || opened.ino !== entry.ino))) {
        return { kind: 'corrupt' };
      }
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > MAX_FILE_BYTES) return { kind: 'corrupt' };
      const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
      if (data && typeof data === 'object' && 'schemaVersion' in data &&
          typeof data.schemaVersion === 'number' && data.schemaVersion !== VERIFICATION_EVIDENCE_SCHEMA_VERSION) {
        return { kind: 'unknown_version' };
      }
      const parsed = verificationEvidenceSchema.safeParse(data);
      return parsed.success ? { kind: 'ok', record: parsed.data } : { kind: 'corrupt' };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { kind: isMissing(error) ? 'missing' : 'corrupt' };
  }
}

export function selectEvidenceCopy(worktreeRead: EvidenceReadResult, mainRead: EvidenceReadResult): EvidenceReadResult {
  if (worktreeRead.kind === 'ok' && mainRead.kind === 'ok') {
    return worktreeRead.record.startedAt >= mainRead.record.startedAt ? worktreeRead : mainRead;
  }
  // Do not substitute an older pass for a potentially newer, unreadable copy.
  const priority = { corrupt: 3, unknown_version: 2, ok: 1, missing: 0 } as const;
  return priority[worktreeRead.kind] >= priority[mainRead.kind] ? worktreeRead : mainRead;
}

type StartedRecord = Extract<VerificationEvidenceRecord, { state: 'started' }>;
type FinishedRecord = Exclude<VerificationEvidenceRecord, StartedRecord>;
type EvidenceMeta = Omit<StartedRecord, 'state' | 'schemaVersion'>;

export function startedEvidence(meta: EvidenceMeta): StartedRecord {
  return {
    schemaVersion: VERIFICATION_EVIDENCE_SCHEMA_VERSION,
    state: 'started',
    runId: meta.runId,
    startedAt: meta.startedAt,
    configFingerprint: meta.configFingerprint,
    commandCount: meta.commandCount,
    taskHead: meta.taskHead,
  };
}

export function evidenceFromGateResult(
  result: VerifyGateResult,
  meta: EvidenceMeta & { finishedAt: string },
): FinishedRecord | undefined {
  if (wasAborted(result)) return undefined;
  const fields = {
    schemaVersion: VERIFICATION_EVIDENCE_SCHEMA_VERSION,
    runId: meta.runId,
    startedAt: meta.startedAt,
    finishedAt: meta.finishedAt,
    configFingerprint: meta.configFingerprint,
    commandCount: meta.commandCount,
  } as const;
  if (result.status === 'skipped') return { ...fields, state: 'skipped', taskHead: meta.taskHead };

  // Only these facts are safe to persist. Gate result diagnostics belong to QA, not evidence.
  const facts = {
    taskHead: result.facts.taskHead,
    testedTree: result.facts.testedTree,
    baseCommit: result.facts.baseCommit,
    baseRef: result.facts.baseRef,
    fetchSucceeded: result.facts.fetchSucceeded,
    snapshot: result.facts.snapshot,
    dirtyAtRun: result.facts.dirtyAtRun,
    baseMode: result.facts.baseMode,
    fallbackReason: result.facts.fallbackReason,
  };
  if (result.status === 'passed') return { ...fields, ...facts, state: 'passed' };
  return {
    ...fields,
    ...facts,
    state: 'failed',
    failureKind: result.reason === 'command_failed' && result.timedOut ? 'timed_out' : result.reason,
    failedCommandIndex: result.reason === 'command_failed' ? result.failedCommandIndex : null,
    conflictedFileCount: result.reason === 'base_conflict' ? result.files.length : null,
  };
}

interface CurrentFacts {
  taskHead: string | null;
  worktreeDirty: boolean | null;
  baseCommit: string | null;
  configFingerprint: string | null;
}

export function classifyVerificationEvidence(
  read: EvidenceReadResult,
  current: CurrentFacts,
  { legacySignoff }: { legacySignoff: boolean },
): TaskVerificationEvidenceView {
  if (read.kind !== 'ok') {
    const reason = read.kind === 'corrupt' ? 'corrupt' :
      read.kind === 'unknown_version' || legacySignoff ? 'legacy' : 'missing';
    return { state: 'unavailable', reason };
  }

  const { state: runState, runId: _runId, schemaVersion: _schemaVersion, ...fields } = read.record;
  const view = { ...fields, runState };
  function unavailable(reason: 'interrupted' | 'unknown' | 'config_changed' | 'task_changed' | 'base_changed'):
    TaskVerificationEvidenceView {
    return { ...view, state: 'unavailable', reason };
  }

  if (runState === 'started') return unavailable('interrupted');
  if (current.configFingerprint === null) return unavailable('unknown');
  if (current.configFingerprint !== read.record.configFingerprint) return unavailable('config_changed');
  if (runState === 'skipped') return { ...view, state: 'skipped', reason: null };

  if (current.taskHead === null || current.worktreeDirty === null) return unavailable('unknown');
  if (current.taskHead !== read.record.taskHead || current.worktreeDirty) return unavailable('task_changed');
  if (read.record.baseRef !== null) {
    if (current.baseCommit === null) return unavailable('unknown');
    if (current.baseCommit !== read.record.baseCommit) return unavailable('base_changed');
  }
  if (runState === 'failed') return { ...view, state: 'failed', reason: read.record.failureKind };
  const { baseMode, snapshot, testedTree, fetchSucceeded, fallbackReason } = read.record;
  if (isFreshBase(baseMode) && snapshot && testedTree !== null && fetchSucceeded && fallbackReason === null) {
    return { ...view, state: 'verified_fresh', reason: null };
  }
  // A fallback always names its reason. A pass that is neither fresh nor a
  // recorded fallback (for example, write-tree failed) is not provable.
  if (fallbackReason === null) return unavailable('unknown');
  return { ...view, state: 'fallback', reason: fallbackReason };
}

interface RecordingDeps {
  specDirs: readonly (string | undefined)[];
  configFingerprint: string;
  commandCount: number;
  readTaskHead: () => Promise<string | null>;
  write?: (
    specDirs: readonly (string | undefined)[],
    record: VerificationEvidenceRecord,
  ) => Promise<readonly EvidenceWriteResult[] | void>;
  log: (message: string) => void;
  now?: () => Date;
  randomUUID?: () => string;
}

function wasAborted(result: VerifyGateResult): boolean {
  return result.status === 'failed' && result.reason === 'command_failed' && result.aborted;
}

export function createEvidenceRecordingGate(gate: VerifyGate, {
  specDirs, configFingerprint, commandCount, readTaskHead, log,
  write = writeVerificationEvidence, now = () => new Date(), randomUUID: newRunId = randomUUID,
}: RecordingDeps): VerifyGate {
  return async (signal, run) => {
    let warned = false;
    function warn(): void {
      if (warned) return;
      warned = true;
      try {
        log(WRITE_WARNING);
      } catch {
        // Observational logging must not affect the gate either.
      }
    }

    async function save(record: VerificationEvidenceRecord): Promise<void> {
      const results = await write(specDirs, record);
      if (results?.some(({ success }) => !success)) warn();
    }

    let meta: EvidenceMeta | undefined;
    try {
      const runId = newRunId();
      const startedAt = now().toISOString();
      let taskHead: string | null = null;
      try {
        taskHead = await readTaskHead();
      } catch {
        warn();
      }
      meta = { runId, startedAt, configFingerprint, commandCount, taskHead };
      if (!run?.beforeReview) await save(startedEvidence(meta));
    } catch {
      warn();
    }

    // A throw or abort deliberately leaves the started marker in place.
    const result = await gate(signal, run);
    // zeenha fork: Create PR trusts a 'passed' record, so a pass before the review
    // is not recorded: the reviewer may still reject this very tree.
    if (run?.beforeReview && result.status !== 'failed') return result;
    if (meta && !signal?.aborted && !wasAborted(result)) {
      try {
        const record = evidenceFromGateResult(result, { ...meta, finishedAt: now().toISOString() });
        if (record) await save(record);
      } catch {
        warn();
      }
    }
    return result;
  };
}

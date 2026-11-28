/** zeenha fork: persist the checks' tested Git state without changing gate verdicts. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  VERIFICATION_BASE_MODES,
  VERIFICATION_EVIDENCE_SCHEMA_VERSION,
  VERIFICATION_FAILURE_KINDS,
  VERIFICATION_FALLBACK_REASONS,
  type VerificationBaseMode,
} from '../../../shared/types/verification-evidence';
import type { VerifyGateResult } from './verify-gate';

export const VERIFICATION_EVIDENCE_FILE = 'verification_evidence.json';
const MAX_FILE_BYTES = 16 * 1024;
const WRITE_WARNING = 'Could not record verification evidence.';

export function isSafeEvidenceRef(ref: string): boolean {
  const prefix = /^refs\/(heads|remotes\/origin)\//.exec(ref)?.[0];
  if (!prefix) return false;
  const name = ref.slice(prefix.length);
  return name.length >= 1 && name.length <= 200 &&
    !/[\s\p{Cc}~^:?*[\\]/u.test(name) && !name.includes('..') && !name.includes('@{') &&
    !name.endsWith('.') &&
    !name.split('/').some((part) => !part || part.startsWith('-') || part.startsWith('.') || part.endsWith('.lock'));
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
      if (!opened.isFile() || opened.size > MAX_FILE_BYTES ||
          (!constants.O_NOFOLLOW && (opened.dev !== entry.dev || opened.ino !== entry.ino))) {
        return { kind: 'corrupt' };
      }
      const buffer = Buffer.alloc(MAX_FILE_BYTES);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length === MAX_FILE_BYTES && (await handle.stat()).size > MAX_FILE_BYTES) return { kind: 'corrupt' };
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
type TestedFacts = Pick<Extract<FinishedRecord, { state: 'passed' }>, 'taskHead' | keyof typeof testedFields>;

// The snapshot facts are optional until the gate supplies them. Never infer a
// tested tree from a legacy verdict; without facts, leave the started marker.
type RecordableGateResult = Extract<VerifyGateResult, { status: 'skipped' }> | (
  Exclude<VerifyGateResult, { status: 'skipped' }> & {
    facts?: TestedFacts & { fetchedCommit?: string | null };
    failedCommandIndex?: number;
    timedOut?: boolean;
    aborted?: boolean;
  }
);
type VerifyGate = (signal?: AbortSignal) => Promise<RecordableGateResult>;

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
  result: RecordableGateResult,
  { runId, startedAt, finishedAt, configFingerprint, commandCount, taskHead }: EvidenceMeta & { finishedAt: string },
): FinishedRecord | undefined {
  const common = { schemaVersion: VERIFICATION_EVIDENCE_SCHEMA_VERSION, runId, startedAt, finishedAt, configFingerprint, commandCount } as const;
  if (result.status === 'skipped') return { ...common, state: 'skipped', taskHead };
  if (result.aborted || !result.facts) return;

  // Allowlist persisted facts: do not write the fetched ref's observation,
  // command text, paths, notes or command output to the spec directories.
  const { taskHead: testedHead, testedTree, baseCommit, baseRef, fetchSucceeded, snapshot, dirtyAtRun, baseMode, fallbackReason } = result.facts;
  const tested = { ...common, taskHead: testedHead, testedTree, baseRef, baseCommit, fetchSucceeded, snapshot, dirtyAtRun, baseMode, fallbackReason };
  if (result.status === 'passed') return { ...tested, state: 'passed' };
  return {
    ...tested,
    state: 'failed',
    failureKind: result.reason === 'base_conflict' ? 'base_conflict' : result.timedOut ? 'timed_out' : 'command_failed',
    failedCommandIndex: result.reason === 'command_failed' ? result.failedCommandIndex ?? null : null,
    conflictedFileCount: result.reason === 'base_conflict' ? result.files.length : null,
  };
}

interface EvidenceRecordingOptions {
  specDirs: readonly (string | undefined)[];
  configFingerprint: string;
  commandCount: number;
  readTaskHead: () => Promise<string | null>;
  log: (message: string) => void;
  write?: typeof writeVerificationEvidence;
  now?: () => Date;
  randomUUID?: () => string;
}

export function createEvidenceRecordingGate(gate: VerifyGate, {
  specDirs, configFingerprint, commandCount, readTaskHead, log,
  write = writeVerificationEvidence, now = () => new Date(), randomUUID: newRunId = randomUUID,
}: EvidenceRecordingOptions): (signal?: AbortSignal) => Promise<VerifyGateResult> {
  return async (signal) => {
    let warned = false;
    const warn = () => {
      if (warned) return;
      warned = true;
      try {
        log(WRITE_WARNING);
      } catch {
        // Recording and reporting are both best effort.
      }
    };
    const persist = async (record: VerificationEvidenceRecord) => {
      try {
        if ((await write(specDirs, record)).some(({ success }) => !success)) warn();
      } catch {
        warn();
      }
    };

    const runId = newRunId();
    const startedAt = now().toISOString();
    let taskHead: string | null = null;
    try {
      taskHead = await readTaskHead();
    } catch {
      warn();
    }
    const meta = { runId, startedAt, taskHead, configFingerprint, commandCount };
    await persist(startedEvidence(meta));
    const result = await gate(signal);
    if (!signal?.aborted) {
      const final = evidenceFromGateResult(result, { ...meta, finishedAt: now().toISOString() });
      if (final) await persist(final);
    }
    return result;
  };
}

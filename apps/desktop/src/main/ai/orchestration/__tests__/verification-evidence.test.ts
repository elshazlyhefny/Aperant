/** zeenha fork: keep verification evidence conservative and separate from QA verdicts. */
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VERIFICATION_FALLBACK_REASONS } from '../../../../shared/types/verification-evidence';
import { isWindows } from '../../../platform';
import {
  classifyVerificationEvidence,
  computeVerificationConfigFingerprint,
  createEvidenceRecordingGate,
  type EvidenceReadResult,
  evidenceFromGateResult,
  filterVerifyCommands,
  isSafeEvidenceRef,
  readVerificationEvidence,
  selectEvidenceCopy,
  startedEvidence,
  VERIFICATION_EVIDENCE_FILE,
  type VerificationEvidenceRecord,
  verificationEvidenceSchema,
  writeVerificationEvidence,
} from '../verification-evidence';
import type { VerifyGateFacts, VerifyGateResult } from '../verify-gate';

const TASK_HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const PRE_GATE_HEAD = 'e'.repeat(40);
const BASE_REF = 'refs/remotes/origin/main';
const STARTED = '2026-11-28T12:00:00.000Z';
const FINISHED = '2026-11-28T12:05:00.000Z';
const RUN_ID = 'a3015839-1e01-4370-bbc8-d7de24bfc927';
const FINGERPRINT = computeVerificationConfigFingerprint({ commands: ['npm test'], baseBranch: 'main' });

const meta = { runId: RUN_ID, startedAt: STARTED, taskHead: PRE_GATE_HEAD, configFingerprint: FINGERPRINT, commandCount: 1 };
const started = startedEvidence(meta);
const skipped = { ...started, state: 'skipped', finishedAt: FINISHED } as const;
const passed = {
  ...started,
  state: 'passed',
  finishedAt: FINISHED,
  taskHead: TASK_HEAD,
  testedTree: TREE,
  baseCommit: BASE,
  baseRef: BASE_REF,
  fetchSucceeded: true,
  snapshot: true,
  dirtyAtRun: false,
  baseMode: 'fresh_contained',
  fallbackReason: null,
} as const;
const failed = { ...passed, state: 'failed', failureKind: 'command_failed', failedCommandIndex: 0, conflictedFileCount: null } as const;
const conflict = { ...failed, failureKind: 'base_conflict', failedCommandIndex: null, conflictedFileCount: 2, testedTree: null } as const;

const facts: VerifyGateFacts = {
  taskHead: TASK_HEAD,
  testedTree: TREE,
  baseCommit: BASE,
  baseRef: BASE_REF,
  fetchSucceeded: true,
  fetchedCommit: BASE,
  snapshot: true,
  dirtyAtRun: false,
  baseMode: 'fresh_contained',
  fallbackReason: null,
};
const passResult = { status: 'passed', base: 'origin/main', baseMerged: true, notes: ['private note'], facts } as const satisfies VerifyGateResult;
const failResult = {
  ...passResult,
  status: 'failed', reason: 'command_failed', command: 'private command', outputTail: 'private output',
  failedCommandIndex: 0, timedOut: false, aborted: false,
} as const satisfies VerifyGateResult;
const finishMeta = { ...meta, finishedAt: FINISHED };
const ok = (record: VerificationEvidenceRecord): EvidenceReadResult => ({ kind: 'ok', record });

const current = { taskHead: TASK_HEAD, worktreeDirty: false, baseCommit: BASE, configFingerprint: FINGERPRINT };
const legacy = { legacySignoff: false };

describe('verification evidence schema', () => {
  it.each([started, passed, failed, skipped, conflict])('accepts $state (failure kind: $failureKind)', (record) => {
    expect(verificationEvidenceSchema.parse(record)).toEqual(record);
  });

  it.each([
    { finishedAt: undefined }, { runId: 'not-a-uuid' }, { startedAt: '2026-11-28T12:00:00Z' },
    { commandCount: -1 }, { commandCount: 0.5 }, { fetchedCommit: BASE }, { schemaVersion: '1' },
  ])('rejects invalid metadata %o', (invalid) => {
    expect(verificationEvidenceSchema.safeParse({ ...passed, ...invalid }).success).toBe(false);
  });

  it('does not accept fields from a different state', () => {
    for (const record of [{ ...started, finishedAt: FINISHED }, { ...skipped, baseRef: BASE_REF }, { ...passed, failedCommandIndex: 0 }]) {
      expect(verificationEvidenceSchema.safeParse(record).success).toBe(false);
    }
  });

  it.each([40, 64])('accepts %i-hex SHAs', (length) => {
    const sha = 'f'.repeat(length);
    expect(verificationEvidenceSchema.safeParse({ ...passed, taskHead: sha, testedTree: sha, baseCommit: sha }).success).toBe(true);
  });

  it.each([
    { conflictedFileCount: null }, { conflictedFileCount: 0 }, { failedCommandIndex: 0 },
  ])('rejects inconsistent base conflicts: %o', (invalid) => {
    expect(verificationEvidenceSchema.safeParse({ ...conflict, ...invalid }).success).toBe(false);
  });

  it('rejects a conflict count on a command failure', () => {
    expect(verificationEvidenceSchema.safeParse({ ...failed, conflictedFileCount: 1 }).success).toBe(false);
  });

  it.each(['refs/heads/topic/feature', 'refs/remotes/origin/main', `refs/heads/${'x'.repeat(200)}`])('allows ref %s', (ref) => {
    expect(isSafeEvidenceRef(ref)).toBe(true);
  });

  it.each([
    'refs/heads/', `refs/heads/${'x'.repeat(201)}`, 'refs/heads/-x', 'refs/heads/topic/-x',
    'refs/heads/x/', 'refs/heads/x.lock', 'refs/remotes/upstream/main',
    ...[' ', '\t', '\n', '\u0000', '\u007f', '\u0085', '~', '^', ':', '?', '*', '[', '\\'].map((char) => `refs/heads/x${char}y`),
  ])('rejects unsafe ref %j', (ref) => {
    expect(isSafeEvidenceRef(ref)).toBe(false);
  });
});

describe('verification fingerprint', () => {
  const commands = ['typecheck', 'test'];
  const fingerprint = (inputs: readonly string[] | undefined, baseBranch = 'main') =>
    computeVerificationConfigFingerprint({ commands: inputs, baseBranch });

  it('is stable, normalizes whitespace, and takes no env input', () => {
    const config = { commands, baseBranch: 'main', env: { IGNORED: 'not fingerprinted' } };
    expect(computeVerificationConfigFingerprint(config)).toBe(fingerprint(commands));
    expect(fingerprint([' typecheck  ', ' ', '', 'test\t'])).toBe(fingerprint(commands));
    expect(filterVerifyCommands([' typecheck  ', ' ', '', 'test\t'])).toEqual(commands);
    expect(fingerprint(undefined)).toBe(fingerprint([]));
    expect(fingerprint(commands)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('changes for additions, removals, edits, reordering, and a different base', () => {
    for (const changed of [['typecheck', 'test', 'lint'], ['test'], ['typecheck', 'test --unit'], ['test', 'typecheck']]) {
      expect(fingerprint(changed)).not.toBe(fingerprint(commands));
    }
    expect(fingerprint(commands, 'release')).not.toBe(fingerprint(commands));
  });
});

describe('verification evidence classifier', () => {
  it.each([
    [{ kind: 'missing' }, false, 'missing'], [{ kind: 'missing' }, true, 'legacy'],
    [{ kind: 'unknown_version' }, false, 'legacy'], [{ kind: 'corrupt' }, true, 'corrupt'],
  ] as const)('classifies %j with legacySignoff=%s', (read, legacySignoff, reason) => {
    expect(classifyVerificationEvidence(read, current, { legacySignoff })).toEqual({ state: 'unavailable', reason });
  });

  it('reports interruption before config or Git staleness checks', () => {
    expect(classifyVerificationEvidence(ok(started), { ...current, configFingerprint: null }, legacy)).toMatchObject({
      state: 'unavailable', reason: 'interrupted', runState: 'started', startedAt: STARTED,
    });
  });

  it('checks only config for skipped runs', () => {
    const unknownGit = { ...current, taskHead: null, worktreeDirty: null, baseCommit: null };
    expect(classifyVerificationEvidence(ok(skipped), unknownGit, legacy)).toMatchObject({ state: 'skipped', reason: null });
    expect(classifyVerificationEvidence(ok(skipped), { ...unknownGit, configFingerprint: null }, legacy)).toMatchObject({
      state: 'unavailable', reason: 'unknown',
    });
    expect(classifyVerificationEvidence(ok(skipped), { ...unknownGit, configFingerprint: OTHER }, legacy)).toMatchObject({
      state: 'unavailable', reason: 'config_changed',
    });
  });

  const differentBaseFingerprint = computeVerificationConfigFingerprint({ commands: ['npm test'], baseBranch: 'release' });
  const staleCases = [
    [{ configFingerprint: null, taskHead: OTHER }, 'unknown'],
    [{ configFingerprint: differentBaseFingerprint, taskHead: OTHER, worktreeDirty: true, baseCommit: OTHER }, 'config_changed'],
    [{ taskHead: null, worktreeDirty: true, baseCommit: OTHER }, 'unknown'],
    [{ taskHead: OTHER, worktreeDirty: null }, 'unknown'],
    [{ taskHead: OTHER, baseCommit: null }, 'task_changed'],
    [{ worktreeDirty: true, baseCommit: OTHER }, 'task_changed'],
    [{ baseCommit: null }, 'unknown'],
    [{ baseCommit: 'missing' }, 'base_changed'],
    [{ baseCommit: OTHER }, 'base_changed'],
  ] as const;

  describe.each([passed, failed])('$state staleness', (record) => {
    it.each(staleCases)('classifies facts %o as %s and retains recorded facts', (changes, reason) => {
      const { schemaVersion: _version, runId: _id, state, ...fields } = record;
      expect(classifyVerificationEvidence(ok(record), { ...current, ...changes }, legacy)).toEqual({
        ...fields, state: 'unavailable', reason, runState: state,
      });
    });

    it('does not treat a null recorded task head as current', () => {
      expect(classifyVerificationEvidence(ok({ ...record, taskHead: null }), current, legacy)).toMatchObject({
        state: 'unavailable', reason: 'task_changed', taskHead: null,
      });
    });
  });

  it.each([failed, conflict, { ...failed, failureKind: 'timed_out' } as const])('reports a current $failureKind failure', (record) => {
    expect(classifyVerificationEvidence(ok(record), current, legacy)).toMatchObject({ state: 'failed', reason: record.failureKind });
  });

  it.each(['fresh_merged', 'fresh_contained'] as const)('recognizes a fresh snapshot with %s', (baseMode) => {
    expect(classifyVerificationEvidence(ok({ ...passed, baseMode }), current, legacy)).toMatchObject({
      state: 'verified_fresh', reason: null,
    });
  });

  it.each(['local_merged', 'local_contained'] as const)('does not count %s with a successful fetch as fresh', (baseMode) => {
    expect(classifyVerificationEvidence(ok({ ...passed, baseMode, fallbackReason: 'fetched_ref_mismatch' }), current, legacy)).toMatchObject({
      state: 'fallback', reason: 'fetched_ref_mismatch',
    });
  });

  it.each(VERIFICATION_FALLBACK_REASONS)('reports fallback reason %s', (fallbackReason) => {
    const record = { ...passed, baseMode: 'unmerged', fallbackReason } as const;
    expect(classifyVerificationEvidence(ok(record), current, legacy)).toMatchObject({ state: 'fallback', reason: fallbackReason });
  });

  it('does not upgrade a recorded fallback even with a fresh base mode', () => {
    const changes = { snapshot: false, testedTree: null, fallbackReason: 'temp_worktree_failed' } as const;
    expect(classifyVerificationEvidence(ok({ ...passed, ...changes }), current, legacy)).toMatchObject({
      state: 'fallback', reason: 'temp_worktree_failed',
    });
  });

  it.each([{ testedTree: null }, { fetchSucceeded: false }] as const)(
    'shows incomplete evidence without a fallback reason as unknown %o', (changes) => {
      expect(classifyVerificationEvidence(ok({ ...passed, ...changes }), current, legacy)).toMatchObject({
        state: 'unavailable', reason: 'unknown',
      });
    },
  );

  it('does not need a current base when no base was recorded', () => {
    const noBase = { ...passed, baseMode: 'unmerged', baseCommit: null, baseRef: null, fallbackReason: 'base_missing' } as const;
    expect(classifyVerificationEvidence(ok(noBase), { ...current, baseCommit: null }, legacy)).toMatchObject({
      state: 'fallback', reason: 'base_missing',
    });
  });
});

describe('verification evidence copy selection', () => {
  const missing = { kind: 'missing' } as const;
  const corrupt = { kind: 'corrupt' } as const;
  const unknown = { kind: 'unknown_version' } as const;
  const valid = ok(passed);

  it('uses the later startedAt, preferring the worktree on ties', () => {
    const newer = ok({ ...started, startedAt: FINISHED });
    expect(selectEvidenceCopy(valid, newer)).toBe(newer);
    expect(selectEvidenceCopy(newer, valid)).toBe(newer);
    expect(selectEvidenceCopy(valid, ok(started))).toBe(valid);
  });

  it.each([
    [valid, missing, valid], [valid, corrupt, corrupt], [valid, unknown, unknown],
    [corrupt, unknown, corrupt], [corrupt, missing, corrupt], [unknown, missing, unknown], [missing, missing, missing],
  ])('applies copy priority in both directions ($0.kind, $1.kind)', (a, b, expected) => {
    expect(selectEvidenceCopy(a, b)).toBe(expected);
    expect(selectEvidenceCopy(b, a)).toBe(expected);
  });
});

describe('verification evidence file I/O', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'verification-evidence-'));
    file = path.join(dir, VERIFICATION_EVIDENCE_FILE);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('atomically replaces evidence in distinct existing dirs, with no leftover temp files', async () => {
    const second = path.join(dir, 'second');
    const missing = path.join(dir, 'missing');
    await mkdir(second);
    await writeFile(file, JSON.stringify(started));
    expect(await writeVerificationEvidence([dir, undefined, `${dir}${path.sep}.`, missing, second], passed)).toEqual([
      { specDir: dir, success: true }, { specDir: second, success: true },
    ]);
    expect(await readdir(dir)).toEqual(['second', VERIFICATION_EVIDENCE_FILE]);
    expect(await readdir(second)).toEqual([VERIFICATION_EVIDENCE_FILE]);
    expect(await readVerificationEvidence(dir)).toEqual(ok(passed));
    expect(await readVerificationEvidence(second)).toEqual(ok(passed));
    if (!isWindows()) expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('reports rename failure, removes its temp file, and still writes the other copy', async () => {
    await mkdir(file);
    const second = path.join(dir, 'second');
    await mkdir(second);
    expect(await writeVerificationEvidence([dir, second], passed)).toEqual([
      { specDir: dir, success: false }, { specDir: second, success: true },
    ]);
    expect(await readdir(dir)).toEqual(['second', VERIFICATION_EVIDENCE_FILE]);
    expect(await readVerificationEvidence(dir)).toEqual({ kind: 'corrupt' });
    expect(await readVerificationEvidence(second)).toEqual(ok(passed));
  });

  it('refuses to write unrecognized fields even when passed a typed record', async () => {
    const extra = { ...passed, outputTail: 'private output' };
    expect(await writeVerificationEvidence([dir], extra)).toEqual([{ specDir: dir, success: false }]);
    expect(await readdir(dir)).toEqual([]);
  });

  it.each([
    { outputTail: 'private output' }, { command: 'private command' }, { env: {} },
    { taskHead: 'not-a-sha' }, { configFingerprint: 'not-a-fingerprint' },
    { baseRef: 'main' }, { baseRef: 'refs/tags/x' }, { baseRef: 'refs/heads/../x' },
    { fallbackReason: 'fetch_failed' }, { baseMode: 'local_merged' }, { baseMode: 'unmerged' },
    { snapshot: false }, { snapshot: false, fallbackReason: 'temp_worktree_failed' },
    { baseRef: null }, { baseCommit: null },
  ])('reads invalid records as corrupt: %o', async (invalid) => {
    await writeFile(file, JSON.stringify({ ...passed, ...invalid }));
    expect(await readVerificationEvidence(dir)).toEqual({ kind: 'corrupt' });
  });

  it('distinguishes a numeric unknown version from corruption', async () => {
    await writeFile(file, JSON.stringify({ schemaVersion: 2, state: 'future' }));
    expect(await readVerificationEvidence(dir)).toEqual({ kind: 'unknown_version' });
    await writeFile(file, JSON.stringify({ ...passed, schemaVersion: '2' }));
    expect(await readVerificationEvidence(dir)).toEqual({ kind: 'corrupt' });
  });

  it('returns missing for ENOENT and corrupt for other OS errors', async () => {
    expect(await readVerificationEvidence(dir)).toEqual({ kind: 'missing' });
    expect(await readVerificationEvidence(path.join(dir, 'missing'))).toEqual({ kind: 'missing' });
    await writeFile(file, 'not a directory');
    expect(await readVerificationEvidence(`${file}\0`)).toEqual({ kind: 'corrupt' });
  });

  it('accepts 16 KiB but not one byte more', async () => {
    const padded = JSON.stringify(passed).padEnd(16 * 1024, ' ');
    await writeFile(file, padded);
    expect(await readVerificationEvidence(dir)).toEqual(ok(passed));
    await writeFile(file, `${padded} `);
    expect(await readVerificationEvidence(dir)).toEqual({ kind: 'corrupt' });
  });

  it('rejects malformed JSON and UTF-8', async () => {
    await writeFile(file, '{');
    expect(await readVerificationEvidence(dir)).toEqual({ kind: 'corrupt' });
    const parts = JSON.stringify(passed).split('origin/main');
    // Nonfatal decoding could silently replace this byte inside a valid base ref.
    await writeFile(file, Buffer.concat([Buffer.from(`${parts[0]}origin/`), Buffer.from([0xff]), Buffer.from(parts[1])]));
    expect(await readVerificationEvidence(dir)).toEqual({ kind: 'corrupt' });
  });

  it.skipIf(isWindows())('does not follow a symlink to valid evidence', async () => {
    const target = path.join(dir, 'target.json');
    await writeFile(target, JSON.stringify(passed));
    await symlink(target, file);
    expect(await readVerificationEvidence(dir)).toEqual({ kind: 'corrupt' });
  });
});

describe('gate result mapping', () => {
  it('records only allowlisted facts for a pass, using the tested head rather than the pre-gate head', () => {
    expect(evidenceFromGateResult(passResult, finishMeta)).toEqual(passed);
  });

  it('records a failed command index or timeout without its command, output or notes', () => {
    expect(evidenceFromGateResult(failResult, finishMeta)).toEqual(failed);
    expect(evidenceFromGateResult({ ...failResult, timedOut: true }, finishMeta)).toEqual({ ...failed, failureKind: 'timed_out' });
  });

  it('records a conflict count without file names', () => {
    expect(evidenceFromGateResult({
      status: 'failed', reason: 'base_conflict', files: ['one', 'two'], base: 'origin/main', notes: ['private note'],
      facts: { ...facts, testedTree: null },
    }, finishMeta)).toEqual(conflict);
  });

  it('does not map an aborted gate result', () => {
    expect(evidenceFromGateResult({ ...failResult, aborted: true }, finishMeta)).toBeUndefined();
  });
});

describe('evidence recording gate', () => {
  function setup() {
    return {
      specDirs: ['spec-dir', undefined],
      configFingerprint: FINGERPRINT,
      commandCount: 1,
      readTaskHead: vi.fn(async () => PRE_GATE_HEAD),
      write: vi.fn(async (_dirs: readonly (string | undefined)[], _record: VerificationEvidenceRecord) => {}),
      log: vi.fn(),
      now: vi.fn(() => new Date(FINISHED)).mockReturnValueOnce(new Date(STARTED)),
      randomUUID: vi.fn(() => RUN_ID),
    };
  }

  it('saves the started marker before running the gate and returns the same result after saving the final record', async () => {
    const deps = setup();
    const signal = new AbortController().signal;
    const gate = vi.fn(async () => {
      expect(deps.write.mock.calls).toEqual([[deps.specDirs, started]]);
      return passResult;
    });
    expect(await createEvidenceRecordingGate(gate, deps)(signal)).toBe(passResult);
    expect(gate).toHaveBeenCalledExactlyOnceWith(signal, undefined);
    expect(deps.write.mock.calls).toEqual([[deps.specDirs, started], [deps.specDirs, passed]]);
    expect(deps.log).not.toHaveBeenCalled();
  });

  it('saves skipped with the pre-gate head', async () => {
    const deps = setup();
    const result = { status: 'skipped' } as const;
    expect(await createEvidenceRecordingGate(async () => result, deps)()).toBe(result);
    expect(deps.write.mock.calls).toEqual([[deps.specDirs, started], [deps.specDirs, skipped]]);
  });

  it('leaves started for an aborted result', async () => {
    const deps = setup();
    const result = { ...failResult, aborted: true };
    expect(await createEvidenceRecordingGate(async () => result, deps)()).toBe(result);
    expect(deps.write.mock.calls).toEqual([[deps.specDirs, started]]);
  });

  it('leaves started if the signal aborts even when the gate returns a pass', async () => {
    const deps = setup();
    const controller = new AbortController();
    const gate = createEvidenceRecordingGate(async () => {
      controller.abort();
      return passResult;
    }, deps);
    expect(await gate(controller.signal)).toBe(passResult);
    expect(deps.write.mock.calls).toEqual([[deps.specDirs, started]]);
  });

  it('rethrows the identical gate error without replacing started', async () => {
    const deps = setup();
    const error = new Error('gate failure');
    await expect(createEvidenceRecordingGate(async () => { throw error; }, deps)()).rejects.toBe(error);
    expect(deps.write.mock.calls).toEqual([[deps.specDirs, started]]);
    expect(deps.log).not.toHaveBeenCalled();
  });

  it('logs the fixed warning once even if the head read and both writes throw', async () => {
    const deps = setup();
    const error = new Error('private information');
    deps.readTaskHead.mockRejectedValue(error);
    deps.write.mockRejectedValue(error);
    expect(await createEvidenceRecordingGate(async () => failResult, deps)()).toBe(failResult);
    expect(deps.write.mock.calls).toEqual([[deps.specDirs, { ...started, taskHead: null }], [deps.specDirs, failed]]);
    expect(deps.log).toHaveBeenCalledExactlyOnceWith('Could not record verification evidence.');
  });

  it('logs once per call for a writer reporting a per-directory failure', async () => {
    const deps = setup();
    const write = vi.fn(async () => [{ specDir: 'spec-dir', success: false }]);
    const gate = createEvidenceRecordingGate(async () => passResult, { ...deps, write });
    expect(await gate()).toBe(passResult);
    expect(await gate()).toBe(passResult);
    expect(write).toHaveBeenCalledTimes(4);
    expect(deps.log.mock.calls).toEqual(Array.from({ length: 2 }, () => ['Could not record verification evidence.']));
  });
});

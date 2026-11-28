/** zeenha fork: check the record format and fail-closed evidence selection. */
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isWindows } from '../../../platform';
import {
  VERIFICATION_EVIDENCE_FILE,
  type EvidenceReadResult,
  type VerificationEvidenceRecord,
  computeVerificationConfigFingerprint,
  createEvidenceRecordingGate,
  filterVerifyCommands,
  readVerificationEvidence,
  selectEvidenceCopy,
  verificationEvidenceSchema,
  writeVerificationEvidence,
} from '../verification-evidence';

const runId = '8eea799a-f791-4aa2-9552-d91ab00170c9';
const startedAt = '2026-11-28T12:00:00.000Z';
const finishedAt = '2026-11-28T12:00:01.000Z';
const configFingerprint = 'f'.repeat(64);
const commandCount = 1;
const preGateHead = 'd'.repeat(40);
const facts = {
  taskHead: 'a'.repeat(40),
  testedTree: 'b'.repeat(40),
  baseRef: 'refs/remotes/origin/release/main',
  baseCommit: 'c'.repeat(40),
  fetchSucceeded: true,
  snapshot: true,
  dirtyAtRun: false,
  baseMode: 'fresh_contained',
  fallbackReason: null,
} as const;
const common = { schemaVersion: 1, runId, startedAt, configFingerprint, commandCount, taskHead: preGateHead } as const;
const started = { ...common, state: 'started' } as const;
const skipped = { ...common, state: 'skipped', finishedAt } as const;
const passed = { ...common, ...facts, state: 'passed', finishedAt } as const;
const failed = {
  ...passed,
  state: 'failed',
  failureKind: 'command_failed',
  failedCommandIndex: 0,
  conflictedFileCount: null,
} as const;
const conflict = { ...failed, failureKind: 'base_conflict', failedCommandIndex: null, conflictedFileCount: 1 } as const;

function accepts(record: unknown): boolean {
  return verificationEvidenceSchema.safeParse(record).success;
}

describe('verification evidence schema', () => {
  it.each([started, skipped, passed, failed, conflict])('accepts $state records but rejects extra fields', (record) => {
    expect(accepts(record)).toBe(true);
    expect(accepts({ ...record, outputTail: 'must not be persisted' })).toBe(false);
  });

  it('checks full SHA, fingerprint, UUID and datetime formats', () => {
    expect(accepts({ ...passed, testedTree: 'b'.repeat(64) })).toBe(true);
    expect(accepts({ ...passed, testedTree: 'b'.repeat(41) })).toBe(false);
    expect(accepts({ ...passed, taskHead: 'A'.repeat(40) })).toBe(false);
    expect(accepts({ ...passed, baseCommit: 'bad' })).toBe(false);
    expect(accepts({ ...passed, configFingerprint: 'x'.repeat(64) })).toBe(false);
    expect(accepts({ ...started, runId: '8eea799a-f791-1aa2-9552-d91ab00170c9' })).toBe(false);
    expect(accepts({ ...skipped, finishedAt: '2026-11-28T12:00:01Z' })).toBe(false);
  });

  it.each(['origin/main', 'refs/tags/main', 'refs/heads/', 'refs/heads/-main', 'refs/heads/a..b', 'refs/heads/a b', 'refs/heads/main@{1}'])('rejects unsafe base ref %s', (baseRef) => {
    expect(accepts({ ...passed, baseRef })).toBe(false);
  });

  it('requires fallbackReason exactly when the base is not fresh or there is no snapshot', () => {
    expect(accepts({ ...passed, fallbackReason: 'fetch_failed' })).toBe(false);
    expect(accepts({ ...failed, baseMode: 'local_merged' })).toBe(false);
    expect(accepts({ ...passed, baseMode: 'local_merged', fallbackReason: 'fetch_failed', baseRef: 'refs/heads/main' })).toBe(true);
    const noSnapshot = { ...passed, snapshot: false, testedTree: null };
    expect(accepts(noSnapshot)).toBe(false);
    expect(accepts({ ...noSnapshot, fallbackReason: 'temp_worktree_failed' })).toBe(true);
    expect(accepts({ ...passed, snapshot: false, fallbackReason: 'temp_worktree_failed' })).toBe(false);
  });

  it('requires base ref and commit to be present or absent together', () => {
    expect(accepts({ ...passed, baseRef: null })).toBe(false);
    expect(accepts({ ...failed, baseCommit: null })).toBe(false);
    expect(accepts({ ...passed, baseMode: 'unmerged', fallbackReason: 'base_missing', baseRef: null, baseCommit: null })).toBe(true);
  });

  it('requires a positive conflict count and no command index only on base conflicts', () => {
    expect(accepts({ ...conflict, failedCommandIndex: 0 })).toBe(false);
    expect(accepts({ ...conflict, conflictedFileCount: null })).toBe(false);
    expect(accepts({ ...conflict, conflictedFileCount: 0 })).toBe(false);
    expect(accepts({ ...failed, conflictedFileCount: 1 })).toBe(false);
    expect(accepts({ ...failed, failureKind: 'timed_out', conflictedFileCount: 1 })).toBe(false);
    expect(accepts({ ...failed, failureKind: 'timed_out' })).toBe(true);
  });
});

describe('verification evidence on disk', () => {
  let root: string;
  let specDir: string;
  let file: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'verification-evidence-test-'));
    specDir = join(root, 'spec');
    await mkdir(specDir);
    file = join(specDir, VERIFICATION_EVIDENCE_FILE);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('reads missing when the directory or file does not exist', async () => {
    await expect(readVerificationEvidence(specDir)).resolves.toEqual({ kind: 'missing' });
    await expect(readVerificationEvidence(join(root, 'absent'))).resolves.toEqual({ kind: 'missing' });
  });

  it.each(['not JSON', '{"schemaVersion":"2"}', JSON.stringify({ ...passed, notes: [] })])('reads corrupt on malformed records', async (content) => {
    await writeFile(file, content);
    await expect(readVerificationEvidence(specDir)).resolves.toEqual({ kind: 'corrupt' });
  });

  it('distinguishes a numeric unknown version', async () => {
    await writeFile(file, JSON.stringify({ schemaVersion: 2 }));
    await expect(readVerificationEvidence(specDir)).resolves.toEqual({ kind: 'unknown_version' });
  });

  it.skipIf(isWindows())('rejects a symlink to an otherwise valid record', async () => {
    const target = join(root, 'valid.json');
    await writeFile(target, JSON.stringify(passed));
    await symlink(target, file);
    await expect(readVerificationEvidence(specDir)).resolves.toEqual({ kind: 'corrupt' });
  });

  it('reads up to 16 KiB and rejects larger files even when the JSON is valid', async () => {
    const payload = JSON.stringify(passed).padEnd(16 * 1024, ' ');
    await writeFile(file, payload);
    await expect(readVerificationEvidence(specDir)).resolves.toEqual({ kind: 'ok', record: passed });
    await writeFile(file, `${payload} `);
    await expect(readVerificationEvidence(specDir)).resolves.toEqual({ kind: 'corrupt' });
  });

  it('atomically replaces records in each existing directory without leaving temporary files', async () => {
    const main = join(root, 'main');
    const missing = join(root, 'absent');
    await mkdir(main);
    await writeVerificationEvidence([specDir, main], started);
    await expect(writeVerificationEvidence([specDir, main, join(specDir, '..', 'spec'), undefined, missing], passed)).resolves.toEqual([
      { specDir, success: true }, { specDir: main, success: true },
    ]);
    for (const dir of [specDir, main]) {
      expect(await readVerificationEvidence(dir)).toEqual({ kind: 'ok', record: passed });
      expect(await readdir(dir)).toEqual([VERIFICATION_EVIDENCE_FILE]);
      if (!isWindows()) expect((await lstat(join(dir, VERIFICATION_EVIDENCE_FILE))).mode & 0o777).toBe(0o600);
    }
    expect(await readdir(root)).not.toContain('absent');
  });

  it('rejects unvalidated writes and cleans up if renaming fails', async () => {
    const invalid = { ...passed, outputTail: 'not allowed' };
    const failure = [{ specDir, success: false }];
    await expect(writeVerificationEvidence([specDir], invalid)).resolves.toEqual(failure);
    expect(await readdir(specDir)).toEqual([]);
    await mkdir(file);
    await expect(writeVerificationEvidence([specDir], passed)).resolves.toEqual(failure);
    expect(await readdir(specDir)).toEqual([VERIFICATION_EVIDENCE_FILE]);
  });
});

describe('selectEvidenceCopy', () => {
  it('prefers the latest startedAt, using the worktree on a tie', () => {
    const worktree = { kind: 'ok', record: passed } as const;
    // A newer started marker must outrank an older pass, even without finishedAt.
    const main = { kind: 'ok', record: { ...started, startedAt: finishedAt } } as const;
    expect(selectEvidenceCopy(worktree, main)).toBe(main);
    expect(selectEvidenceCopy(main, worktree)).toBe(main);
    expect(selectEvidenceCopy(worktree, { kind: 'ok', record: started })).toBe(worktree);
  });

  const copies = [
    { kind: 'missing' }, { kind: 'ok', record: passed }, { kind: 'unknown_version' }, { kind: 'corrupt' },
  ] as const satisfies readonly EvidenceReadResult[];
  for (const [index, lessTrusted] of copies.entries()) {
    for (const winner of copies.slice(index)) {
      if (lessTrusted.kind === 'ok' && winner.kind === 'ok') continue;
      it(`selects ${winner.kind} over ${lessTrusted.kind} in either order`, () => {
        expect(selectEvidenceCopy(lessTrusted, winner)).toBe(winner);
        expect(selectEvidenceCopy(winner, lessTrusted)).toBe(winner);
      });
    }
  }
});

it('fingerprints the normalized command list, order and base branch', () => {
  const commands = ['  npm test ', '', '\t', ' npm  run lint\n'];
  expect(filterVerifyCommands(commands)).toEqual(['npm test', 'npm  run lint']);
  expect(filterVerifyCommands(undefined)).toEqual([]);
  const expected = createHash('sha256').update('{"v":1,"baseBranch":"main","commands":["npm test","npm  run lint"]}').digest('hex');
  expect(computeVerificationConfigFingerprint({ commands, baseBranch: 'main' })).toBe(expected);
  expect(computeVerificationConfigFingerprint({ commands, baseBranch: 'release' })).not.toBe(expected);
  expect(computeVerificationConfigFingerprint({ commands: [...commands].reverse(), baseBranch: 'main' })).not.toBe(expected);
});

describe('createEvidenceRecordingGate', () => {
  const base = 'origin/release/main';
  const notes = ['not persisted'];
  const gateFacts = { ...facts, fetchedCommit: facts.baseCommit };
  const passResult = { status: 'passed', base, baseMerged: true, notes, facts: gateFacts } as const;
  const failResult = {
    ...passResult, status: 'failed', reason: 'command_failed', command: 'npm test', outputTail: 'not persisted', failedCommandIndex: 0,
  } as const;
  const conflictResult = { status: 'failed', reason: 'base_conflict', files: ['private.txt'], base, notes, facts: gateFacts } as const;

  function setup() {
    const specDirs = ['specDir', 'mainSpecDir'];
    return {
      specDirs, configFingerprint, commandCount,
      readTaskHead: vi.fn(async () => preGateHead),
      log: vi.fn(),
      write: vi.fn<typeof writeVerificationEvidence>().mockResolvedValue(specDirs.map((specDir) => ({ specDir, success: true }))),
      now: vi.fn(() => new Date(finishedAt)).mockReturnValueOnce(new Date(startedAt)),
      randomUUID: () => runId,
    };
  }

  it.each([
    [passResult, passed],
    [failResult, failed],
    [{ ...failResult, timedOut: true }, { ...failed, failureKind: 'timed_out' }],
    [conflictResult, conflict],
    [{ status: 'skipped' }, skipped],
  ] as const)('writes started then the final state without changing the verdict (case %#)', async (result, expected) => {
    // Mutable files array matches the gate's public result type.
    const gateResult = 'files' in result ? { ...result, files: [...result.files] } : result;
    const deps = setup();
    const signal = new AbortController().signal;
    const gate = vi.fn(async () => {
      expect(deps.write.mock.calls).toEqual([[deps.specDirs, started]]);
      return gateResult;
    });
    await expect(createEvidenceRecordingGate(gate, deps)(signal)).resolves.toBe(gateResult);
    expect(gate).toHaveBeenCalledExactlyOnceWith(signal);
    expect(deps.write.mock.calls).toEqual([[deps.specDirs, started], [deps.specDirs, expected]]);
    expect(accepts(deps.write.mock.calls[1][1])).toBe(true);
    expect(deps.log).not.toHaveBeenCalled();
  });

  it('leaves started after an aborted result or an aborted signal', async () => {
    const aborted = { ...failResult, aborted: true };
    const deps = setup();
    await expect(createEvidenceRecordingGate(async () => aborted, deps)()).resolves.toBe(aborted);
    expect(deps.write.mock.calls).toEqual([[deps.specDirs, started]]);

    const other = setup();
    const controller = new AbortController();
    const wrapped = createEvidenceRecordingGate(async () => {
      controller.abort();
      return passResult;
    }, other);
    await expect(wrapped(controller.signal)).resolves.toBe(passResult);
    expect(other.write.mock.calls).toEqual([[other.specDirs, started]]);
  });

  it('leaves started if the gate throws or cannot supply facts', async () => {
    const error = new Error('gate error');
    const deps = setup();
    await expect(createEvidenceRecordingGate(async () => { throw error; }, deps)()).rejects.toBe(error);
    expect(deps.write.mock.calls).toEqual([[deps.specDirs, started]]);

    const other = setup();
    const legacy = { status: 'passed', base, baseMerged: true, notes } as const;
    await expect(createEvidenceRecordingGate(async () => legacy, other)()).resolves.toBe(legacy);
    expect(other.write.mock.calls).toEqual([[other.specDirs, started]]);
  });

  it('logs write failures once per run and does not throw', async () => {
    const deps = setup();
    deps.write.mockRejectedValueOnce(new Error('sensitive details'));
    deps.write.mockResolvedValueOnce([{ specDir: deps.specDirs[0], success: false }]);
    await expect(createEvidenceRecordingGate(async () => passResult, deps)()).resolves.toBe(passResult);
    expect(deps.write).toHaveBeenCalledTimes(2);
    expect(deps.log).toHaveBeenCalledExactlyOnceWith('Could not record verification evidence.');
  });

  it('still writes a marker if readTaskHead fails', async () => {
    const deps = setup();
    deps.readTaskHead.mockRejectedValueOnce(new Error('could not read HEAD'));
    await expect(createEvidenceRecordingGate(async () => passResult, deps)()).resolves.toBe(passResult);
    expect(deps.write).toHaveBeenNthCalledWith(1, deps.specDirs, { ...started, taskHead: null } satisfies VerificationEvidenceRecord);
    expect(deps.write).toHaveBeenNthCalledWith(2, deps.specDirs, passed);
    expect(deps.log).toHaveBeenCalledTimes(1);
  });
});

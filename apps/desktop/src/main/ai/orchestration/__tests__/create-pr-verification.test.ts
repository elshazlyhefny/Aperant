/** zeenha fork: verify that only fresh, matching evidence can authorize Create PR. */
import { describe, expect, it } from 'vitest';
import { checkCreatePRVerification, classifyRefreshVerification } from '../create-pr-verification';
import type { EvidenceReadResult, VerificationEvidenceRecord } from '../verification-evidence';
import { describeVerifyGateResult, type VerifyGateFacts, type VerifyGateResult } from '../verify-gate';

const startedAt = '2026-11-28T12:00:00.000Z';
const finishedAt = '2026-11-28T12:00:01.000Z';
const common = {
  schemaVersion: 1,
  runId: '8eea799a-f791-4aa2-9552-d91ab00170c9',
  startedAt,
  taskHead: 'a'.repeat(40),
  configFingerprint: 'f'.repeat(64),
  commandCount: 1,
} as const;
const passed = {
  ...common,
  state: 'passed',
  finishedAt,
  testedTree: 'b'.repeat(40),
  baseRef: 'refs/remotes/origin/main',
  baseCommit: 'c'.repeat(40),
  fetchSucceeded: true,
  snapshot: true,
  dirtyAtRun: false,
  baseMode: 'fresh_contained',
  fallbackReason: null,
} as const;
const nonPassingRecords = [
  { ...common, state: 'started' },
  { ...common, state: 'skipped', finishedAt },
  { ...passed, state: 'failed', failureKind: 'command_failed', failedCommandIndex: 0, conflictedFileCount: null },
] as const satisfies readonly VerificationEvidenceRecord[];
const candidate = { tree: passed.testedTree, commit: 'd'.repeat(40) };
const current = { freshBase: passed.baseCommit, configFingerprint: passed.configFingerprint };
const changedCandidate = { ...candidate, tree: 'e'.repeat(40) };
const changedCurrent = { freshBase: '1'.repeat(40), configFingerprint: '2'.repeat(64) };

function evidence(record: VerificationEvidenceRecord = passed): EvidenceReadResult {
  return { kind: 'ok', record };
}

const fallbackFacts = [
  { fetchSucceeded: false },
  { baseMode: 'local_merged' },
  { baseMode: 'local_contained' },
  { baseMode: 'unmerged' },
  { fallbackReason: 'fetch_failed' },
  { snapshot: false },
  { dirtyAtRun: true },
  { dirtyAtRun: null },
  { testedTree: null },
  { baseCommit: null },
] as const satisfies readonly Partial<Extract<VerificationEvidenceRecord, { state: 'passed' }>>[];

describe('checkCreatePRVerification', () => {
  it('reports a missing record before base, tree, or config mismatches', () => {
    expect(checkCreatePRVerification({ kind: 'missing' }, changedCandidate, changedCurrent)).toMatchObject({
      ok: false, reason: 'record_missing',
    });
  });

  it.each(['corrupt', 'unknown_version'] as const)('reports %s evidence as unreadable even without a fresh base', (kind) => {
    expect(checkCreatePRVerification({ kind }, changedCandidate, { ...changedCurrent, freshBase: null })).toMatchObject({
      ok: false, reason: 'record_unreadable',
    });
  });

  it.each(nonPassingRecords)('reports $state as not passed even without a fresh base', (record) => {
    expect(checkCreatePRVerification(evidence(record), changedCandidate, { ...current, freshBase: null })).toMatchObject({
      ok: false, reason: 'record_not_passed',
    });
  });

  it.each(fallbackFacts)('refuses passing evidence with fallback facts %j before checking the current branch', (facts) => {
    expect(checkCreatePRVerification(
      evidence({ ...passed, ...facts }), changedCandidate, { ...changedCurrent, freshBase: null },
    )).toMatchObject({ ok: false, reason: 'record_fallback' });
  });

  it.each([null, 'origin/main', 'a'.repeat(7), 'a'.repeat(41), 'g'.repeat(40)])('reports unavailable base: %s', (freshBase) => {
    expect(checkCreatePRVerification(evidence(), changedCandidate, { ...changedCurrent, freshBase })).toMatchObject({
      ok: false, reason: 'base_unavailable',
    });
  });

  it('reports a base mismatch before tree and config mismatches', () => {
    expect(checkCreatePRVerification(evidence(), changedCandidate, changedCurrent)).toEqual({
      ok: false,
      reason: 'base_changed',
      details: {
        recordTree: passed.testedTree,
        candidateTree: changedCandidate.tree,
        recordBase: passed.baseCommit,
        freshBase: changedCurrent.freshBase,
        candidateCommit: changedCandidate.commit,
      },
    });
  });

  it('reports a tree mismatch before a config mismatch', () => {
    expect(checkCreatePRVerification(evidence(), changedCandidate, { ...changedCurrent, freshBase: current.freshBase }))
      .toMatchObject({ ok: false, reason: 'tree_changed' });
  });

  it('reports a config mismatch when the base and tree match', () => {
    expect(checkCreatePRVerification(evidence(), candidate, { ...current, configFingerprint: changedCurrent.configFingerprint }))
      .toMatchObject({ ok: false, reason: 'config_changed' });
  });

  it.each(['fresh_merged', 'fresh_contained'] as const)('accepts a matching %s tree with a different commit ID', (baseMode) => {
    expect(checkCreatePRVerification(evidence({ ...passed, baseMode }), candidate, current)).toEqual({ ok: true });
  });

  it('accepts full SHA-256 Git object IDs', () => {
    const record = { ...passed, testedTree: 'b'.repeat(64), baseCommit: 'c'.repeat(64) };
    expect(checkCreatePRVerification(
      evidence(record), { tree: record.testedTree, commit: 'd'.repeat(64) }, { ...current, freshBase: record.baseCommit },
    )).toEqual({ ok: true });
  });

  it('omits missing, abbreviated and non-SHA values from details', () => {
    expect(checkCreatePRVerification(
      evidence({ ...passed, testedTree: null }),
      { commit: './task-worktree', tree: 'b'.repeat(7) },
      { freshBase: 'npm test', configFingerprint: current.configFingerprint },
    )).toEqual({ ok: false, reason: 'record_fallback', details: { recordBase: passed.baseCommit } });
  });
});

describe('classifyRefreshVerification', () => {
  // The gate's own facts do not affect classification; the persisted record does.
  const gateFacts: VerifyGateFacts = {
    taskHead: passed.taskHead, testedTree: passed.testedTree, baseRef: passed.baseRef, baseCommit: passed.baseCommit,
    fetchSucceeded: true, fetchedCommit: passed.baseCommit, baseMode: passed.baseMode, fallbackReason: null,
    dirtyAtRun: false, snapshot: true,
  };
  const passedGate = {
    status: 'passed', base: 'origin/main', baseMerged: true, notes: [], facts: gateFacts,
  } as const satisfies VerifyGateResult;

  it.each(['2026-11-28T11:59:59.999Z', startedAt])('reports fresh evidence started on or after %s', (notBefore) => {
    expect(classifyRefreshVerification(passedGate, evidence(), { notBefore })).toEqual({
      state: 'verified_fresh', description: describeVerifyGateResult(passedGate),
    });
  });

  it('reports fallback when the current record passed without fresh verification', () => {
    const read = evidence({ ...passed, baseMode: 'local_contained', fetchSucceeded: false, fallbackReason: 'fetch_failed' });
    expect(classifyRefreshVerification(passedGate, read, { notBefore: startedAt }).state).toBe('fallback');
  });

  it.each([passed, { ...passed, snapshot: false }] as const)('reports an error for stale evidence (snapshot: $snapshot)', (record) => {
    const notBefore = '2026-11-28T12:00:00.001Z';
    expect(classifyRefreshVerification(passedGate, evidence(record), { notBefore }).state).toBe('error');
  });

  it.each(['missing', 'corrupt', 'unknown_version'] as const)('reports an error when the passed gate record is %s', (kind) => {
    expect(classifyRefreshVerification(passedGate, { kind }, { notBefore: startedAt }).state).toBe('error');
  });

  it.each(nonPassingRecords)('reports an error when the passed gate record is $state', (record) => {
    expect(classifyRefreshVerification(passedGate, evidence(record), { notBefore: startedAt }).state).toBe('error');
  });

  it('reports a failed gate regardless of the record and omits command output', () => {
    const failedGate = {
      status: 'failed',
      reason: 'command_failed',
      command: 'npm test',
      outputTail: 'raw command output',
      failedCommandIndex: 0,
      timedOut: false,
      aborted: false,
      base: null,
      baseMerged: false,
      notes: [],
      facts: gateFacts,
    } as const satisfies VerifyGateResult;
    const classified = classifyRefreshVerification(failedGate, evidence(), { notBefore: startedAt });
    expect(classified).toEqual({ state: 'failed', description: describeVerifyGateResult(failedGate) });
    expect(classified.description).not.toContain(failedGate.outputTail);
  });

  it('reports a skipped gate regardless of the record', () => {
    const skippedGate = { status: 'skipped' } as const;
    expect(classifyRefreshVerification(skippedGate, evidence(), { notBefore: startedAt })).toEqual({
      state: 'skipped', description: describeVerifyGateResult(skippedGate),
    });
  });
});

/** zeenha fork: authorize Create PR only for the tree the automated checks tested. */
import type {
  CreatePRVerificationDetails,
  CreatePRVerificationReason,
  WorktreeRefreshVerificationResult,
} from '../../../shared/types/task';
import type { EvidenceReadResult, VerificationEvidenceRecord } from './verification-evidence';
import { describeVerifyGateResult, type VerifyGateResult } from './verify-gate';

type PassedEvidence = Extract<VerificationEvidenceRecord, { state: 'passed' }>;
type VerificationShas = Omit<CreatePRVerificationDetails, 'reason'>;
type VerificationRefusal = { ok: false; reason: CreatePRVerificationReason; details: VerificationShas };
type RefreshState = Exclude<WorktreeRefreshVerificationResult['state'], 'not_configured' | 'busy'>;

// Match the evidence schema: accept full lowercase Git object IDs, not abbreviated SHAs.
function isFullSha(sha: string | null | undefined): sha is string {
  return typeof sha === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha);
}

function isFreshSnapshot(record: PassedEvidence): boolean {
  return record.fetchSucceeded === true &&
    (record.baseMode === 'fresh_merged' || record.baseMode === 'fresh_contained') &&
    record.fallbackReason === null &&
    record.snapshot === true &&
    record.dirtyAtRun === false &&
    record.testedTree !== null &&
    record.baseCommit !== null;
}

export function checkCreatePRVerification(
  read: EvidenceReadResult,
  candidate: { commit: string; tree: string },
  current: { freshBase: string | null; configFingerprint: string },
): { ok: true } | VerificationRefusal {
  const record = read.kind === 'ok' ? read.record : undefined;
  const { freshBase, configFingerprint } = current;
  const refuse = (reason: CreatePRVerificationReason): VerificationRefusal => {
    const details: VerificationShas = {};
    if (isFullSha(candidate.commit)) details.candidateCommit = candidate.commit;
    if (isFullSha(candidate.tree)) details.candidateTree = candidate.tree;
    if (isFullSha(freshBase)) details.freshBase = freshBase;
    if (record?.state === 'passed' || record?.state === 'failed') {
      if (isFullSha(record.testedTree)) details.recordTree = record.testedTree;
      if (isFullSha(record.baseCommit)) details.recordBase = record.baseCommit;
    }
    return { ok: false, reason, details };
  };

  if (!record) return refuse(read.kind === 'missing' ? 'record_missing' : 'record_unreadable');
  if (record.state !== 'passed') return refuse('record_not_passed');
  if (!isFreshSnapshot(record)) return refuse('record_fallback');
  if (!isFullSha(freshBase)) return refuse('base_unavailable');
  if (record.baseCommit !== freshBase) return refuse('base_changed');
  if (record.testedTree !== candidate.tree) return refuse('tree_changed');
  if (record.configFingerprint !== configFingerprint) return refuse('config_changed');
  return { ok: true };
}

export function classifyRefreshVerification(
  result: VerifyGateResult,
  read: EvidenceReadResult,
  { notBefore }: { notBefore: string },
): { state: RefreshState; description: string } {
  const description = describeVerifyGateResult(result);
  if (result.status !== 'passed') return { state: result.status, description };
  // Both timestamps are ISO UTC strings. Don't reuse a prior record if these writes failed.
  if (read.kind !== 'ok' || read.record.state !== 'passed' || read.record.startedAt < notBefore) {
    return { state: 'error', description };
  }
  return { state: isFreshSnapshot(read.record) ? 'verified_fresh' : 'fallback', description };
}

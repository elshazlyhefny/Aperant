import { describe, expect, it } from 'vitest';
import en from '../../../shared/i18n/locales/en/taskReview.json';
import fr from '../../../shared/i18n/locales/fr/taskReview.json';
import { WORKTREE_CREATE_PR_ERROR_CODES } from '../../../shared/types';
import type { WorktreeCreatePRErrorCode } from '../../../shared/types';
import { getBulkPRErrorMessageKey, isSkippedErrorCode } from '../bulk-pr-errors';

const SKIPPED: WorktreeCreatePRErrorCode[] = ['NO_WORKTREE', 'TASK_NOT_FOUND', 'SPEC_DIR_NOT_FOUND'];
const SERVER_MESSAGE: WorktreeCreatePRErrorCode[] = ['NO_CHANGES', 'SECRETS_DETECTED', 'GH_FAILED', 'MR_FAILED', 'UNKNOWN'];

describe('isSkippedErrorCode', () => {
  it.each(WORKTREE_CREATE_PR_ERROR_CODES)('classifies %s', (code) => {
    expect(isSkippedErrorCode(code)).toBe(SKIPPED.includes(code));
  });

  it('is false for undefined and unrecognised codes', () => {
    expect(isSkippedErrorCode(undefined)).toBe(false);
    expect(isSkippedErrorCode('SOMETHING_ELSE' as WorktreeCreatePRErrorCode)).toBe(false);
  });
});

describe('getBulkPRErrorMessageKey', () => {
  it.each(WORKTREE_CREATE_PR_ERROR_CODES)('returns the expected key for %s', (code) => {
    const key = getBulkPRErrorMessageKey(code);
    if (SERVER_MESSAGE.includes(code)) {
      expect(key).toBeNull();
    } else {
      expect(key).toMatch(/^taskReview:bulkPR\./);
    }
  });

  it('falls back to the raw message (null key) for undefined and unrecognised codes', () => {
    expect(getBulkPRErrorMessageKey(undefined)).toBeNull();
    expect(getBulkPRErrorMessageKey('SOMETHING_ELSE' as WorktreeCreatePRErrorCode)).toBeNull();
  });
});

// zeenha fork: verify the new keys resolve in each locale, without i18n fallback.
it.each([['en', en], ['fr', fr]])('has verification translations in %s', (_language, locale) => {
  expect(locale.bulkPR.errors.verificationMismatch).not.toEqual('');
  expect(locale.bulkPR.errors.verificationUnavailable).not.toEqual('');
  expect(Object.keys(locale.pr.verification.reasons).sort()).toEqual([
    'base_changed', 'base_unavailable', 'config_changed', 'record_fallback',
    'record_missing', 'record_not_passed', 'record_unreadable', 'tree_changed',
  ]);
  expect(Object.keys(locale.pr.verification.refreshResult).sort()).toEqual([
    'busy', 'error', 'failed', 'fallback', 'not_configured', 'skipped', 'verified_fresh',
  ]);
});

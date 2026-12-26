/**
 * QA Signoff Schema
 * =================
 *
 * Zod schema for validating qa_signoff data embedded in implementation_plan.json.
 * Written by the QA reviewer/fixer agents and read by the QA loop.
 *
 * Handles LLM variations like:
 * - "passed" instead of "approved"
 * - "failed" instead of "rejected"
 * - issues as string instead of array
 */

import { z } from 'zod';

// =============================================================================
// QA Status Normalization
// =============================================================================

const QA_STATUS_VALUES = ['approved', 'rejected', 'fixes_applied', 'in_review', 'unknown'] as const;

function normalizeQAStatus(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  const lower = value.toLowerCase().trim();

  const statusMap: Record<string, string> = {
    approved: 'approved',
    passed: 'approved',
    pass: 'approved',
    accepted: 'approved',
    rejected: 'rejected',
    failed: 'rejected',
    fail: 'rejected',
    denied: 'rejected',
    needs_changes: 'rejected',
    fixes_applied: 'fixes_applied',
    fixed: 'fixes_applied',
    in_review: 'in_review',
    reviewing: 'in_review',
    pending: 'in_review',
  };

  return statusMap[lower] ?? 'unknown';
}

// =============================================================================
// QA Issue Schema
// =============================================================================

function coerceIssue(input: unknown): unknown {
  if (typeof input === 'string') {
    return { description: input };
  }
  if (!input || typeof input !== 'object') return input;
  const raw = input as Record<string, unknown>;

  return {
    ...raw,
    // Coerce description: accept message, text, detail as aliases
    description: raw.description ?? raw.message ?? raw.text ?? raw.detail ?? raw.title ?? '',
    // Coerce type: accept severity, level as aliases
    type: raw.type ?? raw.severity ?? raw.level ?? undefined,
  };
}

export const QAIssueSchema = z.preprocess(coerceIssue, z.object({
  description: z.string(),
  type: z.string().optional(),
  title: z.string().optional(),
  location: z.string().optional(),
  fix_required: z.string().optional(),
}).passthrough());

// =============================================================================
// QA Signoff Schema
// =============================================================================

function coerceSignoff(input: unknown): unknown {
  if (!input || typeof input !== 'object') return input;
  const raw = input as Record<string, unknown>;

  // Coerce issues: handle string, single object, or array
  let issues = raw.issues_found ?? raw.issues ?? raw.findings ?? undefined;
  if (typeof issues === 'string') {
    issues = [{ description: issues }];
  } else if (issues && !Array.isArray(issues)) {
    issues = [issues];
  }

  return {
    ...raw,
    status: normalizeQAStatus(raw.status),
    issues_found: issues,
    // Coerce tests_passed: accept test_results as alias
    tests_passed: raw.tests_passed ?? raw.test_results ?? undefined,
  };
}

export const QASignoffSchema = z.preprocess(coerceSignoff, z.object({
  status: z.enum(QA_STATUS_VALUES).default('unknown'),
  qa_session: z.number().optional(),
  issues_found: z.array(QAIssueSchema).optional(),
  tests_passed: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().optional(),
  ready_for_qa_revalidation: z.boolean().optional(),
}).passthrough());

export type ValidatedQASignoff = z.infer<typeof QASignoffSchema>;
export type ValidatedQAIssue = z.infer<typeof QAIssueSchema>;

// =============================================================================
// Follow-ups
// =============================================================================

/**
 * bug: users, data, money or security are affected, or a test cannot catch what it is for.
 * cleanup: comments, docs, names; behaviour does not change.
 * decision: a person has to choose before anyone can build it.
 */
export type QAFollowUpKind = 'bug' | 'cleanup' | 'decision';

/** zeenha fork: a known issue QA approved with (prompts/qa_reviewer.md, PHASE 9). */
export interface QAFollowUp {
  title: string;
  /** Missing when the reviewer gave none or an unknown one: such a follow-up waits for a person. */
  kind?: QAFollowUpKind;
  description: string;
  location?: string;
  suggestedFix?: string;
}

const FOLLOW_UP_KINDS: readonly QAFollowUpKind[] = ['bug', 'cleanup', 'decision'];

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * zeenha fork: the follow-ups of an approving qa_signoff. Read apart from
 * QASignoffSchema on purpose: a badly written follow-up is skipped, and must
 * never make the verdict itself invalid. An entry without a title is skipped.
 */
export function readQAFollowUps(signoff: unknown): QAFollowUp[] {
  if (!signoff || typeof signoff !== 'object') return [];
  const raw = signoff as Record<string, unknown>;
  if (normalizeQAStatus(raw.status) !== 'approved' || !Array.isArray(raw.follow_ups)) return [];
  return raw.follow_ups.flatMap((entry): QAFollowUp[] => {
    if (!entry || typeof entry !== 'object') return [];
    const item = entry as Record<string, unknown>;
    const title = text(item.title).split('\n')[0].trim();
    if (!title) return [];
    const kind = FOLLOW_UP_KINDS.find((k) => k === text(item.kind).toLowerCase());
    const location = text(item.location);
    const suggestedFix = text(item.suggested_fix) || text(item.fix_required);
    return [{
      title,
      description: text(item.description) || title,
      ...(kind ? { kind } : {}),
      ...(location ? { location } : {}),
      ...(suggestedFix ? { suggestedFix } : {}),
    }];
  });
}

/**
 * zeenha fork: which tasks take the short spec pipeline without an AI assessment.
 *
 * Every task paid for an assessment session first, and documentation tasks and
 * small fixes then usually ran the standard pipeline. The task's own metadata
 * already says what kind of work it is, so read that instead. When anything
 * points at risk the answer is null and the AI assessment decides, as before.
 */

import type { TaskMetadata } from '../../../shared/types/task';

export type FastPathMetadata = Partial<
  Pick<
    TaskMetadata,
    | 'ideationType'
    | 'category'
    | 'complexity'
    | 'estimatedEffort'
    | 'impact'
    | 'securitySeverity'
    | 'codeQualitySeverity'
    | 'affectedFiles'
  >
>;

const SMALL = new Set<unknown>(['trivial', 'small']);
const HIGH_RISK = new Set<unknown>(['high', 'major', 'critical']);

/** Work where a short spec costs more than it saves, by path or by wording. */
const RISKY_WORK =
  /migrat|payment|payout|billing|refund|checkout|auth(?!ors?\b|ored|oring|orship)|log-?in\b|password|credential|permission|secret|api[ _-]?key|access[ _-]?token|encrypt/i;

/** A size the user (or the idea) named that is not small. Such a task never takes the fast path. */
export function hasLargerExplicitSize(metadata: FastPathMetadata | null | undefined): boolean {
  return Boolean(metadata?.complexity) && !SMALL.has(metadata?.complexity);
}

/** Why the task may take the short pipeline, or null to let the assessment decide. */
export function fastPathReason(
  metadata: FastPathMetadata | null | undefined,
  taskDescription = '',
): string | null {
  if (!metadata || hasLargerExplicitSize(metadata)) return null;
  if (metadata.ideationType === 'security_hardening' || metadata.category === 'security') return null;
  if ([metadata.impact, metadata.securitySeverity, metadata.codeQualitySeverity].some((level) => HIGH_RISK.has(level))) {
    return null;
  }

  // Documentation about payments or auth is still documentation, so the wording is not checked here.
  if (metadata.ideationType === 'documentation_gaps' || metadata.category === 'documentation') {
    const effort = metadata.estimatedEffort;
    return effort === 'large' || effort === 'complex' ? null : 'documentation task';
  }

  const size = metadata.complexity ?? metadata.estimatedEffort;
  if (!SMALL.has(size)) return null;
  const files = Array.isArray(metadata.affectedFiles) ? metadata.affectedFiles : [];
  if (RISKY_WORK.test([taskDescription, ...files].join('\n'))) return null;
  return `${size} task`;
}

interface RoutingMetadata {
  provider?: string;
  phaseProviders?: Record<string, string>;
}

/**
 * Whether the spec and planning phases are routed to the same provider. False
 * when either is unknown.
 */
export function planningSharesSpecProvider(metadata: RoutingMetadata | null | undefined): boolean {
  const spec = metadata?.phaseProviders?.spec ?? metadata?.provider;
  const planning = metadata?.phaseProviders?.planning ?? metadata?.provider;
  return Boolean(spec) && spec === planning;
}

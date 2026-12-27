/**
 * zeenha fork: a question only the user can answer, asked by a plan.
 *
 * A planner that needed the user's choice could only write it in prose or as a
 * "check the decision" subtask. The build ran anyway: every coder session
 * reported the same open question, its subtask was marked completed, and QA
 * rejected the empty branch until it ran out of rounds. The planner (or a coder
 * that finds the question later) now writes it to the plan's `needs_decision`,
 * the build stops, and the task shows the question. The answer is kept in the
 * task's metadata as `ownerDecisions`.
 */
export interface OwnerDecisionOption {
  /** What is recorded as the answer. */
  value: string;
  /** What choosing it means for the user. */
  effect?: string;
}

export interface OwnerDecisionRequest {
  question: string;
  options: OwnerDecisionOption[];
  /** The option the current plan implements. Any other answer needs a new plan. */
  recommended?: string;
}

export interface OwnerDecision {
  question: string;
  answer: string;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

/** The plan's `needs_decision`. Without a question there is nothing to ask, so it is ignored. */
export function readDecisionRequest(plan: unknown): OwnerDecisionRequest | null {
  const raw = (plan as { needs_decision?: unknown } | null | undefined)?.needs_decision as
    | { question?: unknown; options?: unknown; recommended?: unknown }
    | null
    | undefined;
  const question = text(raw?.question);
  if (!question) return null;
  const options = (Array.isArray(raw?.options) ? raw.options : []).flatMap((entry): OwnerDecisionOption[] => {
    const value = text(entry) ?? text((entry as { value?: unknown } | null)?.value);
    if (!value) return [];
    const effect = text((entry as { effect?: unknown }).effect);
    return [{ value, ...(effect ? { effect } : {}) }];
  });
  const recommended = text(raw?.recommended);
  return { question, options, ...(recommended ? { recommended } : {}) };
}

/** The answers in a task's metadata. */
export function readOwnerDecisions(metadata: unknown): OwnerDecision[] {
  const raw = (metadata as { ownerDecisions?: unknown } | null | undefined)?.ownerDecisions;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): OwnerDecision[] => {
    const question = text((entry as OwnerDecision | null)?.question);
    const answer = text((entry as OwnerDecision | null)?.answer);
    return question && answer ? [{ question, answer }] : [];
  });
}

/** The plan's question, unless the user has already answered it. */
export function openDecision(plan: unknown, metadata: unknown): OwnerDecisionRequest | null {
  const request = readDecisionRequest(plan);
  if (!request) return null;
  return readOwnerDecisions(metadata).some((d) => d.question === request.question) ? null : request;
}

// zeenha fork: Jira and Linear import results, errors and loading flags belong to the
// query generation that produced them (same invariant as Azure Boards' requestIdRef).
import { useMemo, useRef } from 'react';

export interface QueryGeneration {
  /** Start a new generation; every earlier generation becomes stale. */
  start(): number;
  /** Make every outstanding generation stale without starting a request. */
  invalidate(): void;
  /** True only for the latest generation. Reads the ref, so it is correct before React re-renders. */
  isCurrent(generation: number | null | undefined): boolean;
  current(): number;
}

export function useQueryGeneration(): QueryGeneration {
  const ref = useRef(0);
  return useMemo(
    () => ({
      start: () => ++ref.current,
      invalidate: () => {
        ref.current++;
      },
      isCurrent: (g) => g != null && g === ref.current,
      current: () => ref.current
    }),
    []
  );
}

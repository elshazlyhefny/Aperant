/**
 * Hook for loading Linear issues for a selected team/project
 */

import { useCallback, useState, useEffect, useRef } from 'react';
import { useQueryGeneration } from '../../../hooks/useQueryGeneration';
import type { LinearIssue, LinearImportErrorCode } from '../types';

export interface UseLinearIssuesParams {
  projectId: string;
  open: boolean;
  teamId: string;
  linearProjectId: string;
  refreshGeneration: number;
  onQueryStart?: () => void;
}

export function useLinearIssues({
  projectId,
  open,
  teamId,
  linearProjectId,
  refreshGeneration,
  onQueryStart
}: UseLinearIssuesParams) {
  const [result, setResult] = useState<{ generation: number; issues: LinearIssue[] } | null>(null);
  const [isLoadingIssues, setIsLoadingIssues] = useState(false);
  const [error, setError] = useState<LinearImportErrorCode | null>(null);

  const generation = useQueryGeneration();
  const onQueryStartRef = useRef(onQueryStart);
  onQueryStartRef.current = onQueryStart;

  useEffect(() => {
    // zeenha fork: Invalidate the selection at query start, even if the replacement fails.
    void refreshGeneration; // Refresh retries the same query with a new generation.
    const gen = generation.start();
    setResult(null);
    setError(null);
    onQueryStartRef.current?.();
    if (!open || !teamId) {
      setIsLoadingIssues(false);
      return;
    }

    setIsLoadingIssues(true);
    const loadIssues = async () => {
      try {
        const response = await window.electronAPI.getLinearIssues(
          projectId,
          teamId,
          linearProjectId || undefined
        );
        if (!generation.isCurrent(gen)) return;
        if (response.success && response.data) {
          setResult({ generation: gen, issues: response.data });
        } else {
          setError('loadIssues');
        }
      } catch {
        if (!generation.isCurrent(gen)) return;
        setError('unknown');
      } finally {
        if (generation.isCurrent(gen)) setIsLoadingIssues(false);
      }
    };

    loadIssues();
    return generation.invalidate;
  }, [projectId, open, teamId, linearProjectId, refreshGeneration, generation]);

  const resultGeneration = result?.generation;
  const isCurrentResult = useCallback(
    () => generation.isCurrent(resultGeneration),
    [generation, resultGeneration]
  );

  return {
    issues: result?.issues ?? [],
    hasResult: result !== null,
    isLoadingIssues,
    error,
    setError,
    isCurrentResult
  };
}

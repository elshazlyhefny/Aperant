/**
 * Hook for loading Linear projects for a selected team
 */

import { useState, useEffect } from 'react';
import { useQueryGeneration } from '../../../hooks/useQueryGeneration';
import type { LinearProject, LinearImportErrorCode } from '../types';

export function useLinearProjects(
  projectId: string,
  open: boolean,
  selectedTeamId: string
) {
  const [projects, setProjects] = useState<LinearProject[]>([]);
  const [isLoadingProjects, setIsLoadingProjects] = useState(false);
  const [error, setError] = useState<LinearImportErrorCode | null>(null);

  const generation = useQueryGeneration();

  useEffect(() => {
    // zeenha fork: Only the current team's request owns the project list and loading state.
    const gen = generation.start();
    setProjects([]);
    setError(null);
    if (!open || !selectedTeamId) {
      setIsLoadingProjects(false);
      return;
    }

    setIsLoadingProjects(true);
    const loadProjects = async () => {
      try {
        const result = await window.electronAPI.getLinearProjects(
          projectId,
          selectedTeamId
        );
        if (!generation.isCurrent(gen)) return;
        if (result.success && result.data) {
          setProjects(result.data);
        } else {
          setError('loadProjects');
        }
      } catch {
        if (!generation.isCurrent(gen)) return;
        setError('unknown');
      } finally {
        if (generation.isCurrent(gen)) setIsLoadingProjects(false);
      }
    };

    loadProjects();
    return generation.invalidate;
  }, [projectId, open, selectedTeamId, generation]);

  return { projects, isLoadingProjects, error, setError };
}

/**
 * Hook for loading Linear teams
 */

import { useState, useEffect } from 'react';
import type { LinearTeam, LinearImportErrorCode } from '../types';

export function useLinearTeams(projectId: string, open: boolean) {
  const [teams, setTeams] = useState<LinearTeam[]>([]);
  const [isLoadingTeams, setIsLoadingTeams] = useState(false);
  const [error, setError] = useState<LinearImportErrorCode | null>(null);

  useEffect(() => {
    if (!open) return;

    // zeenha fork: Ignore responses from a previous modal session or app project.
    let cancelled = false;
    const loadTeams = async () => {
      setIsLoadingTeams(true);
      setError(null);

      try {
        const result = await window.electronAPI.getLinearTeams(projectId);
        if (cancelled) return;
        if (result.success && result.data) {
          setTeams(result.data);
        } else {
          setError('loadTeams');
        }
      } catch {
        if (!cancelled) setError('unknown');
      } finally {
        if (!cancelled) setIsLoadingTeams(false);
      }
    };

    loadTeams();
    return () => {
      cancelled = true;
    };
  }, [open, projectId]);

  return { teams, isLoadingTeams, error, setError };
}

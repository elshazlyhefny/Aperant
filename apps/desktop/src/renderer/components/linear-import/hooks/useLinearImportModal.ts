/**
 * Main orchestration hook that combines all Linear import functionality
 * Manages state coordination between teams, projects, issues, filtering, selection, and import
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import { useLinearTeams } from './useLinearTeams';
import { useLinearProjects } from './useLinearProjects';
import { useLinearIssues } from './useLinearIssues';
import { useIssueFiltering } from './useIssueFiltering';
import { useIssueSelection } from './useIssueSelection';
import { useLinearImport } from './useLinearImport';
import type { LinearImportResult, LinearImportErrorCode } from '../types';

export interface UseLinearImportModalProps {
  projectId: string;
  open: boolean;
  onImportComplete?: (result: LinearImportResult) => void;
}

export function useLinearImportModal({
  projectId,
  open,
  onImportComplete
}: UseLinearImportModalProps) {
  // Selection state
  const [selectedTeamId, setSelectedTeamId] = useState<string>('');
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [refreshGeneration, setRefreshGeneration] = useState(0);

  // Filter/search state
  const [searchQuery, setSearchQuery] = useState('');
  const [filterState, setFilterState] = useState<string>('all');

  // Load teams
  const {
    teams,
    isLoadingTeams,
    error: teamsError,
    setError: setTeamsError
  } = useLinearTeams(projectId, open);

  // Auto-select first team if only one
  useEffect(() => {
    if (teams.length === 1 && !selectedTeamId) {
      setSelectedTeamId(teams[0].id);
    }
  }, [teams, selectedTeamId]);

  // Load projects for selected team
  const {
    projects,
    isLoadingProjects,
    error: projectsError,
    setError: setProjectsError
  } = useLinearProjects(projectId, open, selectedTeamId);

  // Load issues for selected team/project
  const {
    issues,
    hasResult,
    isLoadingIssues,
    error: issuesError,
    setError: setIssuesError,
    isCurrentResult
  } = useLinearIssues({
    projectId,
    open,
    teamId: selectedTeamId,
    linearProjectId: selectedProjectId,
    refreshGeneration,
    onQueryStart: () => setSelectedIssueIds(prev => prev.size === 0 ? prev : new Set())
  });

  // Filter issues based on search and state
  const { filteredIssues, uniqueStateTypes } = useIssueFiltering(
    issues,
    searchQuery,
    filterState
  );

  // Manage issue selection
  const { selectedIssueIds, setSelectedIssueIds, selectionControls } =
    useIssueSelection(filteredIssues);

  // Local filters may hide selected issues, but only a new server result invalidates them.
  const issuesById = useMemo(() => new Set(issues.map(issue => issue.id)), [issues]);
  const eligibleIds = useMemo(
    () => new Set([...selectedIssueIds].filter(id => issuesById.has(id))),
    [selectedIssueIds, issuesById]
  );

  // Import functionality
  const {
    isImporting,
    importResult,
    error: importError,
    setError: setImportError,
    handleImport
  } = useLinearImport(projectId, onImportComplete);

  // Combined error state (prioritize errors in order of importance)
  const error = importError || issuesError || projectsError || teamsError;
  const setError = useCallback((err: LinearImportErrorCode | null) => {
    setImportError(err);
    setIssuesError(err);
    setProjectsError(err);
    setTeamsError(err);
  }, [setImportError, setIssuesError, setProjectsError, setTeamsError]);

  const handleTeamChange = useCallback((teamId: string) => {
    if (teamId === selectedTeamId) return;
    setSelectedTeamId(teamId);
    setSelectedProjectId('');
  }, [selectedTeamId]);

  // zeenha fork: Refresh the issue query without changing the selected team.
  const handleRefresh = useCallback(() => setRefreshGeneration(g => g + 1), []);

  const canImport = hasResult && eligibleIds.size > 0 && !isImporting && !isLoadingIssues;
  const handleImportClick = useCallback(() => {
    if (!canImport || !isCurrentResult()) return;
    handleImport(eligibleIds);
  }, [canImport, isCurrentResult, handleImport, eligibleIds]);

  // Reset state when modal closes
  const resetState = useCallback(() => {
    setSelectedTeamId('');
    setSelectedProjectId('');
    setRefreshGeneration(0);
    setSelectedIssueIds(new Set());
    setSearchQuery('');
    setFilterState('all');
    setError(null);
  }, [setError, setSelectedIssueIds]);

  return {
    // Data
    teams,
    projects,
    issues: filteredIssues,
    uniqueStateTypes,

    // Selection state
    selectedTeamId,
    selectedProjectId,
    selectedIssueIds: eligibleIds,
    selectionControls,

    // Filter state
    searchQuery,
    filterState,

    // Loading states
    isLoadingTeams,
    isLoadingProjects,
    isLoadingIssues,
    isImporting,

    // Error state
    error,
    setError,

    // Import state
    canImport,
    importResult,

    // Handlers
    setSelectedTeamId: handleTeamChange,
    setSelectedProjectId,
    setSearchQuery,
    setFilterState,
    handleRefresh,
    handleImport: handleImportClick,
    resetState
  };
}

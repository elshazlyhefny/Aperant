/**
 * State and IPC calls for the Jira import modal.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { JiraImportResult, JiraIssue, JiraProject } from '../../../shared/types';
import { useQueryGeneration } from '../../hooks/useQueryGeneration';

const SEARCH_DEBOUNCE_MS = 300;

export interface UseJiraImportProps {
  projectId: string;
  open: boolean;
  /** Default Jira project key (from the project's jiraProjectKey setting) */
  defaultProjectKey?: string;
  onImportComplete?: (result: JiraImportResult) => void;
}

export function useJiraImport({
  projectId,
  open,
  defaultProjectKey,
  onImportComplete
}: UseJiraImportProps) {
  const { t } = useTranslation('jira');

  const [jiraProjects, setJiraProjects] = useState<JiraProject[]>([]);
  const [projectOverride, setProjectOverride] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [searchText, setSearchText] = useState('');
  const [result, setResult] = useState<{
    generation: number;
    query: { projectKey?: string; searchText?: string };
    issues: JiraIssue[];
    nextPageToken?: string;
  } | null>(null);
  const [isLoadingIssues, setIsLoadingIssues] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [showDuplicateConfirm, setShowDuplicateConfirm] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [importResult, setImportResult] = useState<JiraImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadCounter, setReloadCounter] = useState(0);

  const generation = useQueryGeneration();
  const selectedProjectKey = projectOverride ?? defaultProjectKey ?? '';

  const invalidateResult = useCallback(() => {
    setResult(null);
    setSelectedKeys((prev) => (prev.size === 0 ? prev : new Set()));
    setShowDuplicateConfirm(false);
  }, []);

  // Load Jira projects when the modal opens
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      try {
        const result = await window.electronAPI.getJiraProjects(projectId);
        if (cancelled) return;
        if (result.success && result.data) {
          setJiraProjects(result.data);
        } else {
          setError(result.error || t('import.errors.loadProjects'));
        }
      } catch {
        if (!cancelled) setError(t('import.errors.loadProjects'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, projectId, t]);

  // Debounce the search text sent to the server
  useEffect(() => {
    const timer = setTimeout(() => setSearchText(searchInput), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Load the first page of issues
  useEffect(() => {
    if (!open) {
      generation.invalidate();
      invalidateResult();
      setIsLoadingIssues(false);
      setIsLoadingMore(false);
      return;
    }

    // zeenha fork: A replacement query invalidates both selection and outstanding pages.
    const gen = generation.start();
    const query = {
      projectKey: selectedProjectKey || undefined,
      searchText: searchText || undefined
    };
    invalidateResult();
    setIsLoadingMore(false);
    setIsLoadingIssues(true);
    setError(null);
    // reloadCounter is an intentional dependency: bumping it forces a refetch
    void reloadCounter;
    (async () => {
      try {
        const response = await window.electronAPI.getJiraIssues(projectId, query);
        if (!generation.isCurrent(gen)) return;
        if (response.success && response.data) {
          const page = response.data;
          setResult({
            generation: gen,
            query,
            issues: page.issues,
            nextPageToken: page.isLast ? undefined : page.nextPageToken
          });
        } else {
          setError(response.error || t('import.errors.loadIssues'));
        }
      } catch {
        if (!generation.isCurrent(gen)) return;
        setError(t('import.errors.loadIssues'));
      } finally {
        if (generation.isCurrent(gen)) setIsLoadingIssues(false);
      }
    })();
  }, [open, projectId, selectedProjectKey, searchText, reloadCounter, t, generation, invalidateResult]);

  const loadMore = useCallback(async () => {
    const current = result;
    if (!current?.nextPageToken || isLoadingMore || !generation.isCurrent(current.generation)) return;
    const gen = current.generation;
    setIsLoadingMore(true);
    try {
      const response = await window.electronAPI.getJiraIssues(projectId, {
        ...current.query,
        nextPageToken: current.nextPageToken
      });
      if (!generation.isCurrent(gen)) return;
      if (response.success && response.data) {
        const page = response.data;
        setResult((prev) => {
          if (prev?.generation !== gen) return prev;
          const issues = [...prev.issues];
          const known = new Set(issues.map((issue) => issue.key));
          for (const issue of page.issues) {
            if (known.has(issue.key)) continue;
            known.add(issue.key);
            issues.push(issue);
          }
          return { ...prev, issues, nextPageToken: page.isLast ? undefined : page.nextPageToken };
        });
      } else {
        setError(response.error || t('import.errors.loadIssues'));
      }
    } catch {
      if (!generation.isCurrent(gen)) return;
      setError(t('import.errors.loadIssues'));
    } finally {
      if (generation.isCurrent(gen)) setIsLoadingMore(false);
    }
  }, [result, isLoadingMore, generation, projectId, t]);

  const issuesByKey = useMemo(
    () => new Map((result?.issues ?? []).map((issue) => [issue.key, issue])),
    [result]
  );
  const resultGeneration = result?.generation;
  // zeenha fork: Read the ref in handlers so an invalidated result cannot be used before re-render.
  const isCurrentResult = useCallback(
    () => generation.isCurrent(resultGeneration),
    [generation, resultGeneration]
  );

  const toggleIssue = useCallback(
    (key: string) => {
      if (!isCurrentResult() || !issuesByKey.has(key)) return;
      setShowDuplicateConfirm(false);
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    },
    [isCurrentResult, issuesByKey]
  );

  const selectAll = useCallback(() => {
    if (!isCurrentResult()) return;
    setShowDuplicateConfirm(false);
    setSelectedKeys(new Set(issuesByKey.keys()));
  }, [isCurrentResult, issuesByKey]);

  const deselectAll = useCallback(() => {
    setShowDuplicateConfirm(false);
    setSelectedKeys(new Set());
  }, []);

  const setSelectedProjectKey = useCallback((key: string) => {
    setProjectOverride(key);
  }, []);

  const handleRefresh = useCallback(() => setReloadCounter((c) => c + 1), []);

  const runImport = useCallback(
    async (keys: string[], allowDuplicates: boolean) => {
      setShowDuplicateConfirm(false);
      if (keys.length === 0) return;
      setIsImporting(true);
      setError(null);
      try {
        const result = await window.electronAPI.importJiraIssues(
          projectId,
          keys,
          allowDuplicates
        );
        if (result.success && result.data) {
          setImportResult(result.data);
          onImportComplete?.(result.data);
        } else {
          setError(result.error || t('import.errors.import'));
        }
      } catch {
        setError(t('import.errors.import'));
      } finally {
        setIsImporting(false);
      }
    },
    [projectId, onImportComplete, t]
  );

  const { eligibleKeys, duplicateKeys } = useMemo(() => {
    const eligibleKeys = new Set<string>();
    const duplicateKeys = new Set<string>();
    for (const key of selectedKeys) {
      const issue = issuesByKey.get(key);
      if (!issue) continue;
      eligibleKeys.add(key);
      if (issue.alreadyImported) duplicateKeys.add(key);
    }
    return { eligibleKeys, duplicateKeys };
  }, [selectedKeys, issuesByKey]);

  const canImport = result !== null && eligibleKeys.size > 0 && !isLoadingIssues && !isImporting;
  const hasDuplicatePrompt = canImport && showDuplicateConfirm && duplicateKeys.size > 0;

  const handleImport = useCallback(() => {
    if (!canImport || !isCurrentResult()) return;
    if (duplicateKeys.size > 0) {
      setShowDuplicateConfirm(true);
      return;
    }
    void runImport([...eligibleKeys], false);
  }, [canImport, isCurrentResult, duplicateKeys.size, eligibleKeys, runImport]);

  const confirmReimport = useCallback(() => {
    if (!hasDuplicatePrompt || !isCurrentResult()) return;
    void runImport([...eligibleKeys], true);
  }, [hasDuplicatePrompt, isCurrentResult, eligibleKeys, runImport]);

  const skipReimport = useCallback(() => {
    if (!hasDuplicatePrompt || !isCurrentResult()) return;
    void runImport(
      [...eligibleKeys].filter((key) => !duplicateKeys.has(key)),
      false
    );
  }, [hasDuplicatePrompt, isCurrentResult, eligibleKeys, duplicateKeys, runImport]);

  const resetState = useCallback(() => {
    generation.invalidate();
    invalidateResult();
    setJiraProjects([]);
    setProjectOverride(null);
    setSearchInput('');
    setSearchText('');
    setIsLoadingIssues(false);
    setIsLoadingMore(false);
    setIsImporting(false);
    setImportResult(null);
    setError(null);
  }, [generation, invalidateResult]);

  return {
    jiraProjects,
    selectedProjectKey,
    searchInput,
    issues: result?.issues ?? [],
    hasMore: Boolean(result?.nextPageToken),
    isLoadingIssues,
    isLoadingMore,
    selectedKeys: eligibleKeys,
    canImport,
    duplicateCount: duplicateKeys.size,
    showDuplicateConfirm: hasDuplicatePrompt,
    isImporting,
    importResult,
    error,
    setSelectedProjectKey,
    setSearchInput,
    loadMore,
    toggleIssue,
    selectAll,
    deselectAll,
    handleRefresh,
    handleImport,
    confirmReimport,
    skipReimport,
    resetState
  };
}

/** @vitest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Roadmap, RoadmapFeature, Task } from '@shared/types';
import { resetActors, useRoadmapStore } from '../../../stores/roadmap-store';
import { useTaskStore } from '../../../stores/task-store';
import { useFeatureActions } from '../hooks';

const projectId = 'project-1';
const feature: RoadmapFeature = {
  id: 'feature-1',
  title: 'Roadmap feature',
  description: 'Feature description',
  rationale: 'Feature rationale',
  priority: 'should',
  complexity: 'medium',
  impact: 'medium',
  phaseId: 'phase-1',
  dependencies: [],
  status: 'under_review',
  acceptanceCriteria: [],
  userStories: [],
};

const roadmap: Roadmap = {
  id: 'roadmap-1',
  projectId,
  projectName: 'Test project',
  version: '1.0.0',
  vision: 'Test vision',
  targetAudience: { primary: 'Developers', secondary: [] },
  phases: [],
  features: [feature],
  status: 'draft',
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const task: Task = {
  id: '001-roadmap-feature',
  specId: '001-roadmap-feature',
  projectId,
  title: 'Persisted task title',
  description: 'Persisted task description',
  status: 'in_progress',
  subtasks: [],
  logs: [],
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

describe('useFeatureActions.convertFeatureToSpec', () => {
  const electronAPI = window.electronAPI as unknown as Record<string, unknown>;
  let originalConvert: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalConvert = Object.getOwnPropertyDescriptor(electronAPI, 'convertFeatureToSpec');
    electronAPI.convertFeatureToSpec = vi.fn().mockResolvedValue({ success: true, data: task });
    resetActors();
    useTaskStore.setState({ tasks: [], taskOrder: null });
    useRoadmapStore.setState({ roadmap });
  });

  afterEach(() => {
    resetActors();
    if (originalConvert) {
      Object.defineProperty(electronAPI, 'convertFeatureToSpec', originalConvert);
    } else {
      delete electronAPI.convertFeatureToSpec;
    }
  });

  // zeenha fork: the conversion IPC can return the same persisted task on replay.
  it('keeps one task row and one kanban order entry after a replay', async () => {
    useTaskStore.setState({
      taskOrder: {
        backlog: [],
        queue: [],
        in_progress: [],
        ai_review: [],
        human_review: [],
        done: [],
        pr_created: [],
        error: [],
      },
    });
    const { result } = renderHook(() => useFeatureActions());
    const setSelectedFeature = vi.fn();

    await act(async () => {
      await result.current.convertFeatureToSpec(projectId, feature, null, setSelectedFeature);
      await result.current.convertFeatureToSpec(projectId, feature, null, setSelectedFeature);
    });

    expect(electronAPI.convertFeatureToSpec).toHaveBeenCalledTimes(2);
    const { tasks, taskOrder } = useTaskStore.getState();
    expect(tasks.map(({ id }) => id)).toEqual([task.id]);
    expect(Object.values(taskOrder ?? {}).flat().filter((id) => id === task.id)).toHaveLength(1);
  });

  it('merges the returned task into an existing row with the same spec ID', async () => {
    const existing: Task = {
      ...task,
      id: 'loaded-task-id',
      title: 'Old task title',
      location: 'worktree',
    };
    useTaskStore.setState({ tasks: [existing] });
    const { result } = renderHook(() => useFeatureActions());

    await act(async () => {
      await result.current.convertFeatureToSpec(projectId, feature, null, vi.fn());
    });

    expect(useTaskStore.getState().tasks).toEqual([{ ...task, location: 'worktree' }]);
  });

  // zeenha fork: the feature state machine ignores LINK_SPEC in `done`, so the
  // store keeps the feature unchanged and the selected copy falls back to task.specId.
  it('keeps a selected done feature done in the store', async () => {
    const selectedFeature = { ...feature, status: 'done' as const };
    useRoadmapStore.setState({ roadmap: { ...roadmap, features: [selectedFeature] } });
    const { result } = renderHook(() => useFeatureActions());
    const setSelectedFeature = vi.fn();

    await act(async () => {
      await result.current.convertFeatureToSpec(projectId, selectedFeature, selectedFeature, setSelectedFeature);
    });

    expect(useRoadmapStore.getState().roadmap?.features).toEqual([selectedFeature]);
    expect(setSelectedFeature).toHaveBeenCalledExactlyOnceWith({
      ...selectedFeature,
      linkedSpecId: task.specId,
      status: 'done',
    });
  });

  it('syncs a selected under_review feature to the store status in_progress', async () => {
    const selectedFeature = { ...feature, status: 'under_review' as const };
    useRoadmapStore.setState({ roadmap: { ...roadmap, features: [selectedFeature] } });
    const { result } = renderHook(() => useFeatureActions());
    const setSelectedFeature = vi.fn();

    await act(async () => {
      await result.current.convertFeatureToSpec(projectId, selectedFeature, selectedFeature, setSelectedFeature);
    });

    const expectedFeature = { ...selectedFeature, linkedSpecId: task.specId, status: 'in_progress' };
    expect(useRoadmapStore.getState().roadmap?.features).toEqual([expectedFeature]);
    expect(setSelectedFeature).toHaveBeenCalledExactlyOnceWith(expectedFeature);
  });
});

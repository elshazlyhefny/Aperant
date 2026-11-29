/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Idea, IdeationSession, IPCResult } from '../../../shared/types';
import {
  archiveIdeaForProject,
  deleteIdeaForProject,
  deleteMultipleIdeasForProject,
  dismissAllIdeasForProject,
  generateIdeation,
  loadIdeation,
  refreshIdeation,
  stopIdeation,
  useIdeationStore
} from '../ideation-store';

type ElectronAPI = Window['electronAPI'];
type LoadResult = Awaited<ReturnType<ElectronAPI['getIdeation']>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeIdea(id: string): Idea {
  return { id, status: 'draft', type: 'code_improvements' } as Idea;
}

function makeSession(projectId: string, ideas: Idea[] = []): IdeationSession {
  return { id: `session-${projectId}`, projectId, ideas } as IdeationSession;
}

const ideationAPI = {
  getIdeation: vi.fn<ElectronAPI['getIdeation']>(),
  stopIdeation: vi.fn<ElectronAPI['stopIdeation']>(),
  refreshIdeation: vi.fn<ElectronAPI['refreshIdeation']>(),
  generateIdeation: vi.fn<ElectronAPI['generateIdeation']>(),
  dismissAllIdeas: vi.fn<ElectronAPI['dismissAllIdeas']>(),
  archiveIdea: vi.fn<ElectronAPI['archiveIdea']>(),
  deleteIdea: vi.fn<ElectronAPI['deleteIdea']>(),
  deleteMultipleIdeas: vi.fn<ElectronAPI['deleteMultipleIdeas']>()
};
const { getIdeation } = ideationAPI;
const { getState, setState } = useIdeationStore;
const initialTypeStates = { ...getState().typeStates };
const initialConfig = getState().config;
const generationTimeoutMs = 5 * 60 * 1000;
const timeoutLog = '⚠ Generation timed out';

async function loadProject(session: IdeationSession) {
  getIdeation.mockResolvedValueOnce({ success: true, data: session });
  await loadIdeation(session.projectId);
}

beforeEach(() => {
  for (const mock of Object.values(ideationAPI)) mock.mockReset();
  vi.stubGlobal('electronAPI', ideationAPI);
  setState({
    currentProjectId: null,
    session: null,
    config: initialConfig,
    logs: [],
    selectedIds: new Set(),
    isGenerating: false,
    typeStates: { ...initialTypeStates },
    generationStatus: { phase: 'idle', progress: 0, message: '' }
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// zeenha fork: exercise activation ownership through the real store and its async IPC boundary.
describe('ideation store loads', () => {
  it('ignores a load from the first A activation after switching A -> B -> A', async () => {
    const first = deferred<LoadResult>();
    const second = deferred<LoadResult>();
    const newerSession = makeSession('A', [makeIdea('new')]);
    getIdeation.mockReturnValueOnce(first.promise);

    const firstLoad = loadIdeation('A');
    await loadProject(makeSession('B'));
    getIdeation.mockReturnValueOnce(second.promise);
    const secondLoad = loadIdeation('A');

    second.resolve({ success: true, data: newerSession });
    await secondLoad;
    expect(getState().session).toBe(newerSession);

    first.resolve({ success: true, data: makeSession('A', [makeIdea('old')]) });
    await firstLoad;
    expect(getState()).toMatchObject({ currentProjectId: 'A', session: newerSession });
  });

  it('only the latest overlapping load of the same project commits', async () => {
    const first = deferred<LoadResult>();
    const second = deferred<LoadResult>();
    const newerSession = makeSession('A', [makeIdea('new')]);
    getIdeation.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const firstLoad = loadIdeation('A');
    const secondLoad = loadIdeation('A');
    first.resolve({ success: true, data: makeSession('A', [makeIdea('old')]) });
    await firstLoad;
    expect(getState().session).toBeNull();

    second.resolve({ success: true, data: newerSession });
    await secondLoad;
    expect(getState().session).toBe(newerSession);
  });

  it('loads B even when A was generating at switch time', async () => {
    await loadProject(makeSession('A'));
    setState({ isGenerating: true });
    const sessionB = makeSession('B');

    await loadProject(sessionB);

    expect(getIdeation).toHaveBeenLastCalledWith('B');
    expect(getState()).toMatchObject({ currentProjectId: 'B', session: sessionB, isGenerating: false });
  });
});

describe('ideation store generation timeouts', () => {
  it.each([
    { target: 'B', returnToA: false },
    { target: 'a later activation of A', returnToA: true }
  ])('A generation timer does not fail $target', async ({ returnToA }) => {
    vi.useFakeTimers();
    await loadProject(makeSession('A'));
    generateIdeation('A');

    await loadProject(makeSession('B'));
    if (returnToA) await loadProject(makeSession('A'));

    const visibleGeneration = {
      isGenerating: true,
      generationStatus: { phase: 'generating', progress: 30, message: 'New generation' },
      typeStates: { ...initialTypeStates, code_improvements: 'generating' },
      logs: ['New generation started']
    } as const;
    setState({ ...visibleGeneration, logs: [...visibleGeneration.logs] });

    vi.advanceTimersByTime(generationTimeoutMs + 1);

    expect(getState()).toMatchObject(visibleGeneration);
  });

  it('a superseded timer neither clears the newer timer nor fails generation', async () => {
    vi.useFakeTimers();
    await loadProject(makeSession('A'));
    generateIdeation('A');
    vi.advanceTimersByTime(1000);
    generateIdeation('A');

    vi.advanceTimersByTime(generationTimeoutMs - 1000 + 1);
    expect(getState()).toMatchObject({ isGenerating: true, generationStatus: { phase: 'generating' } });
    expect(getState().logs).not.toContain(timeoutLog);

    vi.advanceTimersByTime(1000);
    expect(getState()).toMatchObject({ isGenerating: false, generationStatus: { phase: 'error' } });
    expect(getState().logs.filter((log) => log === timeoutLog)).toEqual([timeoutLog]);
  });
});

describe('ideation store mutations', () => {
  it('ignores a late dismiss-all from A after switching A -> B', async () => {
    const result = deferred<IPCResult>();
    ideationAPI.dismissAllIdeas.mockReturnValueOnce(result.promise);
    await loadProject(makeSession('A', [makeIdea('a1')]));

    const dismiss = dismissAllIdeasForProject('A');
    const sessionB = makeSession('B', [makeIdea('b1')]);
    await loadProject(sessionB);
    getState().addLog('B log');

    result.resolve({ success: true });
    expect(await dismiss).toBe(true);
    expect(ideationAPI.dismissAllIdeas).toHaveBeenCalledWith('A');
    expect(getState()).toMatchObject({ session: sessionB, logs: ['B log'] });
  });

  it.each([
    {
      method: 'archiveIdea',
      args: ['A', 'shared-id'],
      run: () => archiveIdeaForProject('A', 'shared-id')
    },
    {
      method: 'deleteIdea',
      args: ['A', 'shared-id'],
      run: () => deleteIdeaForProject('A', 'shared-id')
    },
    {
      method: 'deleteMultipleIdeas',
      args: ['A', ['shared-id']],
      run: () => deleteMultipleIdeasForProject('A', ['shared-id'])
    }
  ] as const)('ignores a late $method from A after switching to B', async ({ method, args, run }) => {
    const result = deferred<IPCResult>();
    ideationAPI[method].mockReturnValueOnce(result.promise);
    await loadProject(makeSession('A', [makeIdea('shared-id')]));

    const mutation = run();
    const sessionB = makeSession('B', [makeIdea('shared-id'), makeIdea('b2')]);
    await loadProject(sessionB);
    getState().selectAllIdeas(['shared-id', 'b2']);
    getState().addLog('B log');

    result.resolve({ success: true });
    expect(await mutation).toBe(true);
    expect(ideationAPI[method]).toHaveBeenCalledWith(...args);
    expect(getState()).toMatchObject({
      session: sessionB,
      selectedIds: new Set(['shared-id', 'b2']),
      logs: ['B log']
    });
  });

  it.each([true, false])('returns a late stop result (%s) without logging to B', async (success) => {
    const result = deferred<IPCResult>();
    ideationAPI.stopIdeation.mockReturnValueOnce(result.promise);
    await loadProject(makeSession('A'));

    const stop = stopIdeation('A');
    await loadProject(makeSession('B'));
    getState().addLog('B log');

    result.resolve({ success });
    expect(await stop).toBe(success);
    expect(ideationAPI.stopIdeation).toHaveBeenCalledWith('A');
    expect(getState().logs).toEqual(['B log']);
  });

  it('a late refresh keeps B intact but uses the original project and config for IPC', async () => {
    const result = deferred<IPCResult>();
    ideationAPI.stopIdeation.mockReturnValueOnce(result.promise);
    await loadProject(makeSession('A'));
    const configA = getState().config;

    const refresh = refreshIdeation('A');
    await loadProject(makeSession('B', [makeIdea('b1')]));
    getState().setConfig({ maxIdeasPerType: configA.maxIdeasPerType + 1 });
    getState().selectAllIdeas(['b1']);
    getState().addLog('B log');
    getState().setTypeState('code_improvements', 'completed');
    getState().setGenerationStatus({ phase: 'complete', progress: 100, message: 'B complete' });
    const before = getState();
    expect(ideationAPI.refreshIdeation).not.toHaveBeenCalled();

    result.resolve({ success: true });
    await refresh;

    expect(getState()).toBe(before);
    expect(ideationAPI.stopIdeation).toHaveBeenCalledWith('A');
    expect(ideationAPI.refreshIdeation).toHaveBeenCalledExactlyOnceWith('A', configA);
  });

  it('applies idea mutations and logs while the same project stays active', async () => {
    const session = makeSession('A', ['a1', 'a2', 'a3', 'a4'].map(makeIdea));
    const result = deferred<IPCResult>();
    ideationAPI.dismissAllIdeas.mockReturnValueOnce(result.promise);
    ideationAPI.archiveIdea.mockResolvedValueOnce({ success: true });
    ideationAPI.deleteIdea.mockResolvedValueOnce({ success: true });
    ideationAPI.deleteMultipleIdeas.mockResolvedValueOnce({ success: true });
    await loadProject(session);
    getState().selectAllIdeas(['a1', 'a2', 'a3', 'a4']);

    const dismiss = dismissAllIdeasForProject('A');
    // Reloading A should not invalidate a pending mutation under the same activation.
    await loadProject(session);
    result.resolve({ success: true });
    expect(await dismiss).toBe(true);
    expect(getState().session?.ideas.map((idea) => idea.status)).toEqual(Array(4).fill('dismissed'));

    expect(await archiveIdeaForProject('A', 'a1')).toBe(true);
    expect(getState().session?.ideas[0]).toMatchObject({ id: 'a1', status: 'archived' });

    expect(await deleteIdeaForProject('A', 'a2')).toBe(true);
    expect(getState().session?.ideas.map((idea) => idea.id)).toEqual(['a1', 'a3', 'a4']);
    expect(getState().selectedIds).toEqual(new Set(['a1', 'a3', 'a4']));

    expect(await deleteMultipleIdeasForProject('A', ['a3', 'a4'])).toBe(true);
    expect(getState()).toMatchObject({
      session: { ideas: [{ id: 'a1', status: 'archived' }] },
      selectedIds: new Set(),
      logs: ['All ideas dismissed', 'Idea archived', 'Idea deleted', '2 ideas deleted']
    });
  });

  it('stops and refreshes the visible generation while the same project stays active', async () => {
    ideationAPI.stopIdeation.mockResolvedValue({ success: true });
    await loadProject(makeSession('A', [makeIdea('a1')]));
    setState({ isGenerating: true });
    getState().setConfig({ enabledTypes: ['code_improvements'] });
    const config = getState().config;

    expect(await stopIdeation('A')).toBe(true);
    expect(getState()).toMatchObject({
      isGenerating: false,
      generationStatus: { phase: 'idle' },
      logs: ['Stopping ideation generation...', 'Ideation generation stopped']
    });

    await refreshIdeation('A');
    expect(ideationAPI.refreshIdeation).toHaveBeenCalledExactlyOnceWith('A', config);
    expect(getState()).toMatchObject({
      session: null,
      isGenerating: true,
      generationStatus: { phase: 'generating' },
      typeStates: { ...initialTypeStates, code_improvements: 'generating' },
      logs: ['Refreshing ideation in parallel...']
    });
  });
});

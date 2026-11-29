/**
 * @vitest-environment jsdom
 *
 * zeenha fork: keep the preview matched to the selected file and task even
 * when directory listings and file reads finish out of order.
 */
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../../../shared/types';
import type { IPCResult } from '../../../../shared/types/common';
import type { FileNode } from '../../../../shared/types/project';
import { TaskFiles } from '../TaskFiles';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('../../../stores/settings-store', () => {
  const state = { settings: { preferredIDE: undefined, customIDEPath: undefined } };
  return { useSettingsStore: (select?: (value: typeof state) => unknown) => (select ? select(state) : state) };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockDeferredRequests<T>() {
  const pending = new Map<string, ReturnType<typeof deferred<IPCResult<T>>>>();
  const request = vi.fn((path: string) => {
    const response = pending.get(path);
    if (!response) throw new Error(`No deferred response registered for ${path}`);
    // Each call consumes its own response, even when the same file is read again.
    pending.delete(path);
    return response.promise;
  });
  const defer = (path: string) => {
    const response = deferred<IPCResult<T>>();
    pending.set(path, response);
    return response;
  };
  return { request, defer };
}

async function respond<T>(response: ReturnType<typeof deferred<IPCResult<T>>>, data: T) {
  await act(async () => {
    response.resolve({ success: true, data });
  });
}

const one = '/specs/one';
const two = '/specs/two';
const task: Task = {
  id: 't1',
  specId: 's',
  projectId: 'p1',
  title: 'T',
  description: '',
  status: 'backlog',
  subtasks: [],
  logs: [],
  specsPath: one,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

function file(dir: string, name: string, isDirectory = false): FileNode {
  return { path: `${dir}/${name}`, name, isDirectory };
}

const specOne = file(one, 'spec.md');
const specTwo = file(two, 'spec.md');
const a = file(one, 'a.md');
const b = file(one, 'b.md');
const filesOne = [b, a, specOne, file(one, 'notes.txt'), file(one, 'folder.md', true)];
const filesTwo = [file(two, 'new.json'), specTwo];
const contentError = 'tasks:files.errorLoadingContent';

function option(name: string) {
  return screen.getByRole('option', { name });
}

function expectSelection(name: string) {
  expect(screen.getByRole('option', { selected: true })).toBe(option(name));
  // The name appears once in the list option and once in the preview header.
  expect(screen.getAllByText(name, { exact: true })).toHaveLength(2);
}

function expectOnlyNewFiles() {
  const list = within(screen.getByRole('listbox'));
  expect(list.getAllByRole('option')).toHaveLength(2);
  expect(option('spec.md')).toBeInTheDocument();
  expect(option('new.json')).toBeInTheDocument();
}

describe('TaskFiles', () => {
  let lists: ReturnType<typeof mockDeferredRequests<FileNode[]>>;
  let reads: ReturnType<typeof mockDeferredRequests<string>>;

  beforeEach(() => {
    lists = mockDeferredRequests<FileNode[]>();
    reads = mockDeferredRequests<string>();
    vi.stubGlobal('electronAPI', {
      listDirectory: lists.request,
      readFile: reads.request,
      worktreeOpenInIDE: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function renderWithList() {
    const list = lists.defer(one);
    const spec = reads.defer(specOne.path);
    const view = render(<TaskFiles task={task} />);
    await respond(list, filesOne);
    expect(reads.request).toHaveBeenCalledExactlyOnceWith(specOne.path);
    expectSelection(specOne.name);
    return { ...view, spec };
  }

  async function selectAThenB() {
    const { container, spec } = await renderWithList();
    await respond(spec, 'Initial spec');
    expect(screen.getByText('Initial spec')).toBeInTheDocument();
    const readA = reads.defer(a.path);
    const readB = reads.defer(b.path);
    fireEvent.click(option(a.name));
    fireEvent.click(option(b.name));
    expect(reads.request).toHaveBeenNthCalledWith(2, a.path);
    expect(reads.request).toHaveBeenNthCalledWith(3, b.path);
    return { container, readA, readB };
  }

  it('keeps the latest selection and preview when an older read succeeds late', async () => {
    const { readA, readB } = await selectAThenB();
    await respond(readB, 'Preview B');
    expect(screen.getByText('Preview B')).toBeInTheDocument();
    await respond(readA, 'Preview A');

    expectSelection(b.name);
    expect(screen.getByText('Preview B')).toBeInTheDocument();
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument();
  });

  it.each(['rejection', 'failure result'] as const)('ignores a stale read %s', async (failure) => {
    const { readA, readB } = await selectAThenB();
    await respond(readB, 'Preview B');
    await act(async () => {
      if (failure === 'rejection') {
        readA.reject(new Error('Cannot read A'));
      } else {
        readA.resolve({ success: false, error: 'Cannot read A' });
      }
    });

    expectSelection(b.name);
    expect(screen.getByText('Preview B')).toBeInTheDocument();
    expect(screen.queryByText(contentError)).not.toBeInTheDocument();
  });

  it('keeps the new preview loading when the stale read completes first', async () => {
    const { container, readA, readB } = await selectAThenB();
    await respond(readA, 'Preview A');

    expectSelection(b.name);
    // No directory load is active, so the spinner belongs to the preview.
    expect(screen.getByRole('button', { name: 'tasks:files.refresh' })).toBeEnabled();
    expect(container.querySelector('.animate-spin')).toBeInTheDocument();
    expect(screen.queryByText('Initial spec')).not.toBeInTheDocument();
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument();
    expect(screen.queryByText('Preview B')).not.toBeInTheDocument();
    expect(screen.queryByText(contentError)).not.toBeInTheDocument();

    await respond(readB, 'Preview B');
    expect(screen.getByText('Preview B')).toBeInTheDocument();
  });

  it('resets a pending preview and auto-selects the new spec exactly once on a directory switch', async () => {
    const { rerender, spec: oldSpec } = await renderWithList();
    const newList = lists.defer(two);
    const newSpec = reads.defer(specTwo.path);
    rerender(<TaskFiles task={{ ...task, specsPath: two }} />);

    expect(screen.queryByRole('option')).not.toBeInTheDocument();
    expect(screen.queryByText(specOne.name)).not.toBeInTheDocument();
    await respond(oldSpec, 'Old spec content');
    expect(screen.queryByText('Old spec content')).not.toBeInTheDocument();
    expect(screen.queryByText(contentError)).not.toBeInTheDocument();

    await respond(newList, filesTwo);
    expectOnlyNewFiles();
    expectSelection(specTwo.name);
    await respond(newSpec, 'New spec content');
    expect(screen.getByText('New spec content')).toBeInTheDocument();
    expect(screen.queryByText('Old spec content')).not.toBeInTheDocument();
    expect(reads.request.mock.calls).toEqual([[specOne.path], [specTwo.path]]);
  });

  it('ignores an old directory listing that arrives after the new list', async () => {
    const oldList = lists.defer(one);
    const newList = lists.defer(two);
    const newSpec = reads.defer(specTwo.path);
    const { rerender } = render(<TaskFiles task={task} />);
    rerender(<TaskFiles task={{ ...task, specsPath: two }} />);

    await respond(newList, filesTwo);
    await respond(newSpec, 'New spec content');
    expectOnlyNewFiles();
    await respond(oldList, filesOne);

    expectOnlyNewFiles();
    expectSelection(specTwo.name);
    expect(screen.getByText('New spec content')).toBeInTheDocument();
    expect(lists.request.mock.calls).toEqual([[one], [two]]);
    expect(reads.request).toHaveBeenCalledExactlyOnceWith(specTwo.path);
  });

  it('shows no spec path after the path is cleared, even when an old preview finishes', async () => {
    const { rerender, spec } = await renderWithList();
    await respond(spec, 'Initial spec');
    const readA = reads.defer(a.path);
    fireEvent.click(option(a.name));
    expect(reads.request).toHaveBeenLastCalledWith(a.path);
    rerender(<TaskFiles task={{ ...task, specsPath: undefined }} />);

    expect(screen.getByText('tasks:files.noSpecPath')).toBeInTheDocument();
    await respond(readA, 'Preview A');
    expect(screen.getByText('tasks:files.noSpecPath')).toBeInTheDocument();
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(screen.queryByText('Preview A')).not.toBeInTheDocument();
    expect(lists.request).toHaveBeenCalledExactlyOnceWith(one);
  });

  it('updates the selection and preview with ArrowDown, End, ArrowUp, and Home', async () => {
    const { spec } = await renderWithList();
    await respond(spec, 'Initial spec');
    expect(screen.getAllByRole('option')).toHaveLength(3); // No directories or .txt files.
    const listbox = screen.getByRole('listbox');
    const moves = [
      { key: 'ArrowDown', target: a },
      { key: 'End', target: b },
      { key: 'ArrowUp', target: a },
      { key: 'Home', target: specOne },
    ];
    for (const [index, { key, target }] of moves.entries()) {
      const read = reads.defer(target.path);
      fireEvent.keyDown(listbox, { key });
      expect(reads.request).toHaveBeenNthCalledWith(index + 2, target.path);
      expectSelection(target.name);
      const content = `Preview after ${key}`;
      await respond(read, content);
      expect(screen.getByText(content)).toBeInTheDocument();
    }

    fireEvent.keyDown(listbox, { key: 'ArrowUp' });
    expect(reads.request).toHaveBeenCalledTimes(5);
    expectSelection(specOne.name);
  });

  it('retries the selected file after a preview error', async () => {
    const { spec } = await renderWithList();
    await act(async () => {
      spec.resolve({ success: false, error: 'Cannot read spec' });
    });
    expect(screen.getByText(contentError)).toBeInTheDocument();

    const retry = reads.defer(specOne.path);
    fireEvent.click(screen.getByRole('button', { name: 'tasks:files.retry' }));
    expect(reads.request.mock.calls).toEqual([[specOne.path], [specOne.path]]);
    await respond(retry, 'Recovered spec content');

    expectSelection(specOne.name);
    expect(screen.getByText('Recovered spec content')).toBeInTheDocument();
    expect(screen.queryByText(contentError)).not.toBeInTheDocument();
  });
});

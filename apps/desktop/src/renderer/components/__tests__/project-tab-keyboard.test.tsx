/**
 * @vitest-environment jsdom
 *
 * zeenha fork: Project selectors are native buttons so keyboard and screen-reader
 * users can navigate the strip and keep their place when closing a project.
 */
import '@testing-library/jest-dom/vitest';
import { DndContext, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import { horizontalListSortingStrategy, SortableContext } from '@dnd-kit/sortable';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../../shared/types';
import { ProjectTabBar } from '../ProjectTabBar';
import { TooltipProvider } from '../ui/tooltip';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } })
}));
vi.mock('../AuthStatusIndicator', () => ({ AuthStatusIndicator: () => null }));
vi.mock('../UsageIndicator', () => ({ UsageIndicator: () => null }));

beforeAll(() => {
  if (!('ResizeObserver' in globalThis)) {
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    };
  }
  if (!('IntersectionObserver' in globalThis)) {
    (globalThis as Record<string, unknown>).IntersectionObserver = class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    };
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

function createProject(id: string, name: string): Project {
  return {
    id,
    name,
    path: `/projects/${id}`,
    autoBuildPath: '.auto-claude',
    settings: {
      model: 'sonnet',
      memoryBackend: 'memory',
      linearSync: false,
      notifications: { onTaskComplete: false, onTaskFailed: false, onReviewNeeded: false, sound: false }
    },
    createdAt: new Date(0),
    updatedAt: new Date(0)
  };
}

const alpha = createProject('alpha', 'Alpha');
const beta = createProject('beta', 'Beta');
const gamma = createProject('gamma', 'Gamma');
const projects = [alpha, beta, gamma];
const closeLabel = 'projectTab.closeTabAriaLabel';
const settingsLabel = 'projectTab.settings';

type BarProps = ComponentProps<typeof ProjectTabBar>;

function BarWithProviders(props: BarProps) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));
  return (
    <TooltipProvider>
      <DndContext sensors={sensors}>
        <SortableContext items={props.projects.map(({ id }) => id)} strategy={horizontalListSortingStrategy}>
          <ProjectTabBar {...props} />
        </SortableContext>
      </DndContext>
    </TooltipProvider>
  );
}

function getGroup() {
  return screen.getByRole('group', { name: 'projectTab.navigationLabel' });
}

function renderBar(props: Partial<BarProps> = {}) {
  const handlers = {
    onProjectSelect: vi.fn(),
    onProjectClose: vi.fn(),
    onAddProject: vi.fn(),
    onSettingsClick: vi.fn()
  };
  let currentProps: BarProps = { projects, activeProjectId: 'beta', ...handlers, ...props };
  const result = render(<BarWithProviders {...currentProps} />);

  function selector(id: string) {
    const button = result.container.querySelector<HTMLButtonElement>(`[data-project-selector="${id}"]`);
    if (!button) throw new Error(`Expected a selector for project ${id}`);
    return button;
  }

  function closeButton(id: string) {
    const tab = selector(id).parentElement;
    if (!tab) throw new Error(`Expected a tab wrapper for project ${id}`);
    return within(tab).getByRole('button', { name: closeLabel });
  }

  function rerenderBar(nextProps: Partial<BarProps>) {
    currentProps = { ...currentProps, ...nextProps };
    result.rerender(<BarWithProviders {...currentProps} />);
  }

  return { ...result, ...handlers, selector, closeButton, rerenderBar };
}

async function flushFrame() {
  await act(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  }));
}

describe('ProjectTabBar keyboard accessibility', () => {
  it('puts the project selectors in a named group, separate from Add Project', () => {
    const { selector } = renderBar();
    const group = getGroup();
    expect(group.querySelectorAll('[data-project-selector]')).toHaveLength(3);
    for (const { id, name } of projects) {
      expect(within(group).getByRole('button', { name })).toBe(selector(id));
    }
    expect(group).not.toContainElement(screen.getByRole('button', { name: 'projectTab.addProjectAriaLabel' }));
  });

  it('marks only the active project as current and updates it on selection', () => {
    const { selector, rerenderBar } = renderBar();

    expect(selector('alpha')).not.toHaveAttribute('aria-current');
    expect(selector('beta')).toHaveAttribute('aria-current', 'true');
    expect(selector('gamma')).not.toHaveAttribute('aria-current');

    rerenderBar({ activeProjectId: 'gamma' });

    expect(selector('alpha')).not.toHaveAttribute('aria-current');
    expect(selector('beta')).not.toHaveAttribute('aria-current');
    expect(selector('gamma')).toHaveAttribute('aria-current', 'true');
  });

  it('keeps only native buttons in the strip tab order', () => {
    const { selector, closeButton } = renderBar();
    const group = getGroup();
    const tabbable = Array.from(group.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]'))
      .filter((el) => el.tabIndex >= 0 && !el.matches(':disabled'));

    expect(tabbable.map((el) => el.tagName)).toEqual(Array(7).fill('BUTTON'));
    expect(tabbable).toEqual([
      selector('alpha'), closeButton('alpha'),
      selector('beta'), within(group).getByRole('button', { name: settingsLabel }), closeButton('beta'),
      selector('gamma'), closeButton('gamma')
    ]);
    expect(group.querySelector('[aria-roledescription]')).toBeNull();
    expect(group.querySelector(':not(button)[role="button"]')).toBeNull();

    for (const { id } of projects) {
      const button = selector(id);
      act(() => button.focus());
      expect(button).toHaveFocus();
    }
  });

  it('leaves Enter and Space to the native selector button and selects on click', () => {
    const { selector, onProjectSelect } = renderBar();
    const button = selector('alpha');

    expect(button.tagName).toBe('BUTTON');
    expect(button).toHaveAttribute('type', 'button');
    act(() => button.focus());
    // jsdom doesn't synthesize a click from key presses. Verify native activation isn't blocked.
    expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(button, { key: ' ' })).toBe(true);
    fireEvent.click(button);
    expect(onProjectSelect).toHaveBeenCalledExactlyOnceWith('alpha');
  });

  it('preserves global project shortcuts', () => {
    const { onProjectSelect, onProjectClose } = renderBar();

    fireEvent.keyDown(window, { key: '1', ctrlKey: true });
    fireEvent.keyDown(window, { key: '2', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'Tab', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'Tab', ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: 'w', ctrlKey: true });

    expect(onProjectSelect.mock.calls).toEqual([['alpha'], ['beta'], ['gamma'], ['alpha']]);
    expect(onProjectClose).toHaveBeenCalledExactlyOnceWith('beta');
  });

  it('does not intercept plain Tab', () => {
    const { onProjectSelect, onProjectClose } = renderBar();

    expect(fireEvent.keyDown(window, { key: 'Tab' })).toBe(true);
    expect(onProjectSelect).not.toHaveBeenCalled();
    expect(onProjectClose).not.toHaveBeenCalled();
  });

  it('scrolls the new active selector into view without scrolling on array-only changes', () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    const { selector, rerenderBar } = renderBar();
    spy.mockClear();

    rerenderBar({ activeProjectId: 'gamma' });

    expect(spy).toHaveBeenCalledExactlyOnceWith({ block: 'nearest', inline: 'nearest' });
    expect(spy.mock.contexts.at(-1)).toBe(selector('gamma'));

    rerenderBar({ projects: [...projects] });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('focuses the selector at the removed tab’s index after clicking Close', async () => {
    const { closeButton, onProjectClose, rerenderBar, selector } = renderBar();
    const close = closeButton('beta');
    act(() => close.focus());
    fireEvent.click(close);
    expect(onProjectClose).toHaveBeenCalledExactlyOnceWith('beta');

    rerenderBar({ projects: [alpha, gamma], activeProjectId: 'alpha' });
    await waitFor(() => expect(selector('gamma')).toHaveFocus());
  });

  it('focuses the new last selector when closing the last tab', async () => {
    const { closeButton, onProjectClose, rerenderBar, selector } = renderBar();
    const close = closeButton('gamma');
    act(() => close.focus());
    fireEvent.click(close);
    expect(onProjectClose).toHaveBeenCalledExactlyOnceWith('gamma');

    rerenderBar({ projects: [alpha, beta] });
    await waitFor(() => expect(selector('beta')).toHaveFocus());
  });

  it('returns focus after Ctrl+W when focus was inside the strip', async () => {
    const { onProjectClose, rerenderBar, selector } = renderBar();
    const button = selector('beta');
    act(() => button.focus());
    fireEvent.keyDown(button, { key: 'w', ctrlKey: true });
    expect(onProjectClose).toHaveBeenCalledExactlyOnceWith('beta');

    rerenderBar({ projects: [alpha, gamma], activeProjectId: 'gamma' });
    await waitFor(() => expect(selector('gamma')).toHaveFocus());
  });

  it('leaves focus on Close while the requested project is still present', async () => {
    const { closeButton, onProjectClose, rerenderBar } = renderBar();
    const close = closeButton('beta');
    act(() => close.focus());
    fireEvent.click(close);
    expect(onProjectClose).toHaveBeenCalledExactlyOnceWith('beta');

    rerenderBar({ projects: [...projects] });
    await flushFrame();
    expect(close).toHaveFocus();
  });

  it('does not take focus when Ctrl+W was requested outside the strip', async () => {
    const { onProjectClose, rerenderBar } = renderBar();
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.body).toHaveFocus();
    fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    expect(onProjectClose).toHaveBeenCalledExactlyOnceWith('beta');

    rerenderBar({ projects: [alpha, gamma], activeProjectId: 'gamma' });
    await flushFrame();
    expect(document.body).toHaveFocus();
  });

  it('keeps Close and Settings labeled without nesting buttons', () => {
    const { container } = renderBar();
    const group = within(getGroup());

    expect(container.querySelectorAll('button button')).toHaveLength(0);
    const closeButtons = group.getAllByRole('button', { name: closeLabel });
    expect(closeButtons).toHaveLength(3);
    for (const button of closeButtons) {
      expect(button).toHaveAttribute('aria-label', closeLabel);
    }
    expect(group.getByRole('button', { name: settingsLabel })).toHaveAttribute('aria-label', settingsLabel);
  });
});

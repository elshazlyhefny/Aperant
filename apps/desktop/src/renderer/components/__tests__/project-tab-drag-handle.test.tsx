/**
 * @vitest-environment jsdom
 *
 * zeenha fork: Project tab drag listeners live on a pointer-only handle so the
 * selector stays a plain native button for keyboard and screen-reader users.
 */
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SortableProjectTab } from '../SortableProjectTab';
import { TooltipProvider } from '../ui/tooltip';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } })
}));

const { pointerSpy, activatorSpy } = vi.hoisted(() => ({
  pointerSpy: vi.fn(),
  activatorSpy: vi.fn<(node: HTMLElement | null) => void>()
}));

vi.mock('@dnd-kit/sortable', () => ({
  useSortable: () => ({
    attributes: { role: 'button', tabIndex: 0, 'aria-roledescription': 'sortable' },
    listeners: { onPointerDown: pointerSpy },
    setNodeRef: vi.fn(),
    setActivatorNodeRef: activatorSpy,
    transform: null,
    transition: undefined,
    isDragging: false
  })
}));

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

const project = { id: 'alpha', name: 'Alpha' } as never;

function renderTab({ isActive = true, tabIndex = 0 } = {}) {
  const { container } = render(
    <TooltipProvider>
      <SortableProjectTab
        project={project}
        isActive={isActive}
        canClose
        tabIndex={tabIndex}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onSettingsClick={vi.fn()}
      />
    </TooltipProvider>
  );
  const selector = container.querySelector<HTMLElement>('[data-project-selector]');
  if (!selector) throw new Error('Expected a project selector');
  return { container, selector };
}

function getHandle() {
  const handle = activatorSpy.mock.calls
    .map(([node]) => node)
    .filter((node) => node !== null)
    .pop();
  if (!handle) throw new Error('Expected a drag handle registered as the sortable activator');
  return handle;
}

describe('SortableProjectTab drag handle', () => {
  beforeEach(() => {
    pointerSpy.mockClear();
    activatorSpy.mockClear();
  });

  it('wires drag listeners to the pointer-only handle, not the selector', () => {
    const { selector } = renderTab();
    const handle = selector.previousElementSibling;
    if (!handle) throw new Error('Expected the drag handle before the project selector');

    expect(activatorSpy).toHaveBeenCalledWith(handle);
    expect(handle).toHaveAttribute('aria-hidden', 'true');
    fireEvent.pointerDown(handle);
    expect(pointerSpy).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(selector);
    expect(pointerSpy).toHaveBeenCalledTimes(1);
  });

  it('places the handle immediately before the selector as a sibling', () => {
    const { selector } = renderTab();
    const handle = getHandle();

    expect(handle.parentElement).toBe(selector.parentElement);
    expect(handle.nextElementSibling).toBe(selector);
    expect(selector).not.toContainElement(handle);
  });

  it('does not spread sortable attributes or add stray tab stops', () => {
    const { container, selector } = renderTab();

    expect(container.querySelector('[aria-roledescription]')).toBeNull();
    expect(selector.parentElement).not.toHaveAttribute('role');
    expect(selector.parentElement).not.toHaveAttribute('tabindex');
    expect(getHandle()).not.toHaveAttribute('tabindex');
  });

  it('uses the tab index only for the shortcut hint in the focus tooltip', async () => {
    const { selector } = renderTab({ tabIndex: 4 });

    expect(selector).not.toHaveAttribute('tabindex');
    act(() => selector.focus());
    // Radix renders the hint in both the visible tooltip and its accessible copy.
    expect(await screen.findAllByText('Ctrl+5')).not.toHaveLength(0);
  });

  it.each([true, false])('renders a native selector without nested buttons (active: %s)', (isActive) => {
    const { container, selector } = renderTab({ isActive });

    expect(selector.tagName).toBe('BUTTON');
    expect(selector).toHaveAttribute('type', 'button');
    expect(selector).toHaveAccessibleName('Alpha');
    if (isActive) {
      expect(selector).toHaveAttribute('aria-current', 'true');
    } else {
      expect(selector).not.toHaveAttribute('aria-current');
    }
    expect(container.querySelectorAll('button button')).toHaveLength(0);
  });
});

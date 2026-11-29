/**
 * @vitest-environment jsdom
 */

import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useQueryGeneration } from './useQueryGeneration';

describe('useQueryGeneration', () => {
  it('increments and returns a new generation on each start', () => {
    const { result } = renderHook(() => useQueryGeneration());

    expect(result.current.current()).toBe(0);
    expect(result.current.start()).toBe(1);
    expect(result.current.start()).toBe(2);
    expect(result.current.current()).toBe(2);
  });

  it('recognizes only the latest generation as current', () => {
    const { result } = renderHook(() => useQueryGeneration());
    const first = result.current.start();
    expect(result.current.isCurrent(first)).toBe(true);

    const latest = result.current.start();
    expect(result.current.isCurrent(first)).toBe(false);
    expect(result.current.isCurrent(latest)).toBe(true);
  });

  it('never considers null or undefined current', () => {
    const { result } = renderHook(() => useQueryGeneration());

    expect(result.current.isCurrent(null)).toBe(false);
    expect(result.current.isCurrent(undefined)).toBe(false);

    result.current.start();
    expect(result.current.isCurrent(null)).toBe(false);
    expect(result.current.isCurrent(undefined)).toBe(false);
  });

  it('invalidates the latest request by advancing the counter', () => {
    const { result } = renderHook(() => useQueryGeneration());
    const generation = result.current.start();

    expect(result.current.invalidate()).toBeUndefined();
    expect(result.current.isCurrent(generation)).toBe(false);
    expect(result.current.current()).toBe(generation + 1);
  });

  it('preserves the object identity and counter across re-renders', () => {
    const { result, rerender } = renderHook(() => useQueryGeneration());
    const before = result.current;
    const generation = before.start();

    rerender();

    expect(result.current).toBe(before);
    expect(result.current.current()).toBe(generation);
    expect(result.current.start()).toBe(generation + 1);
  });
});

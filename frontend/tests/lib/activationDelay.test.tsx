/**
 * `useActivationDelay` (#211): a control ignores the activation for `ms` after it appears, counted
 * on a monotonic clock, with no timer and no render of its own.
 */
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useActivationDelay } from '../../src/lib/activationDelay';

describe('useActivationDelay', () => {
  beforeEach(() => {
    // Every timer is fake: a `setTimeout` left by the hook would show in `getTimerCount`.
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn020 not settled before `ms` after it appeared, settled from `ms` on', () => {
    const { result } = renderHook(() => useActivationDelay(500));
    expect(result.current()).toBe(false);
    vi.advanceTimersByTime(499);
    expect(result.current()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(result.current()).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(result.current()).toBe(true);
  });

  it('rn020 counts from when the component appeared, not from when the page loaded', () => {
    vi.advanceTimersByTime(5_000);
    const { result } = renderHook(() => useActivationDelay(500));
    expect(result.current()).toBe(false);
    vi.advanceTimersByTime(500);
    expect(result.current()).toBe(true);
  });

  it('rn020 a component that appears again counts again', () => {
    const first = renderHook(() => useActivationDelay(500));
    vi.advanceTimersByTime(600);
    expect(first.result.current()).toBe(true);
    first.unmount();

    const again = renderHook(() => useActivationDelay(500));
    expect(again.result.current()).toBe(false);
  });

  it('rn020 a render does not restart the count, and the check is the same function', () => {
    const { result, rerender } = renderHook(() => useActivationDelay(500));
    const settled = result.current;
    vi.advanceTimersByTime(300);
    rerender();
    expect(result.current).toBe(settled);
    vi.advanceTimersByTime(200);
    expect(result.current()).toBe(true);
  });

  it('rn020 no timer: nothing waits to run, before or after it unmounts, and no new render', () => {
    let renders = 0;
    const { result, unmount } = renderHook(() => {
      renders += 1;
      return useActivationDelay(500);
    });
    expect(vi.getTimerCount()).toBe(0);
    const before = renders;
    vi.advanceTimersByTime(1_000);
    expect(renders, 'nenhuma renderização por causa do tempo').toBe(before);
    const settled = result.current;
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    // Gone from the screen: nothing to activate any more.
    expect(settled()).toBe(false);
  });

  it('rn020 a change of the system clock does not move the count (monotonic clock)', () => {
    const { result } = renderHook(() => useActivationDelay(500));
    // The wall clock jumps an hour back, and then ahead; the delay is not about it.
    vi.setSystemTime(Date.now() - 3_600_000);
    vi.advanceTimersByTime(500);
    expect(result.current()).toBe(true);

    const other = renderHook(() => useActivationDelay(500));
    vi.setSystemTime(Date.now() + 3_600_000);
    expect(other.result.current()).toBe(false);
  });
});

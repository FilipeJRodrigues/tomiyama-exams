import { useCallback, useLayoutEffect, useRef } from 'react';

/**
 * Activation delay of a control that appears where another one was (#211): a double click, a
 * double tap or a repeated Enter meant for the control that was there must not activate the one
 * that took its place. In a dialog, "Encerrar mesmo assim" opens a step whose buttons appear in
 * the same place, and the focus goes to one of them: the second click (or Enter) would close the
 * dialog, or remove attendances the examiner never saw.
 *
 * The component that calls it keeps the moment it appeared on the screen; the returned
 * `settled()` is false until `ms` passed since then, and the caller ignores the activation
 * meanwhile. Click, tap, Enter and Space all reach a button's `onClick`, so guarding that
 * handler covers them.
 *
 * Nothing changes on the screen: the control is neither disabled nor `aria-disabled` (the focus
 * may land on it as it appears, and a screen reader would announce it as unavailable, and never
 * again once it is). No timer either: the moment is compared on each activation, with the
 * monotonic `performance.now()` (a change of the system clock does not move it), so nothing
 * renders again and nothing is left running after it unmounts.
 *
 * Call it in a component that mounts with the control (for a control that appears later than the
 * rest, its own component), so the delay counts from when that control appeared.
 */
export function useActivationDelay(ms: number): () => boolean {
  /** When it appeared; `null` before it is on the screen (and after it left). */
  const shownAt = useRef<number | null>(null);

  // Layout effect: set as the control reaches the screen, before any event can reach it.
  useLayoutEffect(() => {
    shownAt.current = performance.now();
    return () => {
      shownAt.current = null;
    };
  }, []);

  return useCallback(
    () => shownAt.current !== null && performance.now() - shownAt.current >= ms,
    [ms],
  );
}

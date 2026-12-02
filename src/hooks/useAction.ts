import { useCallback, useLayoutEffect, useRef } from 'react';

/**
 * A stable function identity that always dispatches to the latest
 * closure. The wrapper is created once and the handler ref syncs in a
 * layout effect — safe because wrappers only fire from user events,
 * never during render. Memoized children can take the returned function
 * as a prop without re-rendering on every parent render.
 */
export const useAction = <Args extends readonly unknown[], Result>(
  handler: (...args: Args) => Result,
): ((...args: Args) => Result) => {
  const latest = useRef(handler);
  useLayoutEffect(() => {
    latest.current = handler;
  });
  return useCallback((...args: Args): Result => latest.current(...args), []);
};

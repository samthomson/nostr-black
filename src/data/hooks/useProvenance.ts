import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { store, eventKey } from '@/data/store';
import { getEventRoute, type TransportRoute } from '@/net/net';

export interface Provenance {
  /** Relays that served this event. Grows if a late one also has it. */
  foundOn: string[] | undefined;
  route: TransportRoute | undefined;
}

/**
 * Where an event came from, read from the store rather than threaded down
 * as props. A late relay answering after a page sealed adds to `foundOn`,
 * and the note updates without the page moving.
 */
export const useProvenance = (id: string): Provenance => {
  const key = eventKey(id);

  const subscribe = useCallback(
    (onChange: () => void) => store.subscribe(key, onChange),
    [key],
  );
  const snapshot = useCallback(() => store.get(key), [key]);

  const state = useSyncExternalStore(subscribe, snapshot, snapshot);

  // Copy-on-change: the store keeps `foundOn` referentially stable until a
  // relay actually adds to it, so keying the defensive copy on the store
  // array's identity gives callers one stable reference per content —
  // instead of a fresh array every render.
  const foundOn = useMemo(
    () => state.foundOn ? [...state.foundOn] : undefined,
    [state.foundOn],
  );

  return {
    foundOn,
    route: state.event ? getEventRoute(state.event) : undefined,
  };
};

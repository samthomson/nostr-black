import { useCallback } from 'react';
import type { NostrEvent } from '@nostrify/nostrify';
import { store } from '@/data/store';

/** Kind 5 removes the events it tags — anything, for any watcher. */
const isDeletion = (events: readonly NostrEvent[]): boolean =>
  events.some((e) => e.kind === 5);

/**
 * A store-wide subscription that wakes only when an ingest batch could
 * change the caller's answer.
 *
 * Store-wide watchers used to fire — and re-run their whole snapshot — on
 * every event of any kind: one public-feed reaction re-assembled the
 * private feed and re-decrypted every connection record. The relevance
 * check is O(events in the batch); the snapshot is not. `isRelevant` must
 * be referentially stable (useCallback) or every render resubscribes.
 *
 * Deletions always wake: a kind 5 can remove events of any kind, so
 * "this batch cannot touch my data" is not decidable from kinds alone.
 */
export const useRelevantIngest = (
  isRelevant: (events: readonly NostrEvent[]) => boolean,
): ((onChange: () => void) => () => void) =>
  useCallback(
    (onChange: () => void) =>
      store.watch({
        onIngest: (_keys, events) => {
          if (isDeletion(events) || isRelevant(events)) onChange();
        },
        onClear: () => onChange(),
      }),
    [isRelevant],
  );

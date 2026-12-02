import { useEffect, useRef, type ReactNode } from 'react';
import type { RelayEntry } from '@/data/routing';
import { getSelf, setSelf } from '@/data/context';
import { scheduler } from '@/data/scheduler';
import { store } from '@/data/store';
import { persister } from '@/data/persist/persist';
import { startResolver } from '@/data/resolver';
import { loadCachedRelayLists, rememberRelayLists } from '@/lib/relayCache';
import { useBootstrap } from '@/data/hooks/useBootstrap';
import { useAppContext } from '@/hooks/useAppContext';
import { useUserState } from '@/hooks/useUserState';
import { useCurrentUser } from '@/hooks/useCurrentUser';

/**
 * Feeds React state into the data layer.
 *
 * The store and scheduler are module singletons — they outlive any tree and
 * have no context to read — so identity and relay config are pushed in from
 * here. Children declare their wants during their own effects, which run
 * first; the scheduler only reads this when a batch flushes, well after.
 *
 * Disk hydration runs in the same breath. Restore uses the replaceable
 * conflict rule, so a live fetch that won cannot be overwritten by an
 * older row from disk.
 */
export const DataProvider = ({ children }: { children: ReactNode }) => {
  const { config } = useAppContext();
  const { state } = useUserState();
  const { user } = useCurrentUser();

  const pubkey = user?.pubkey;
  const myRelays = state.relayMetadata.relays;
  const discovery = config.discoveryRelays;

  useBootstrap();

  useEffect(() => {
    void persister.start();
    const stopResolver = startResolver();
    // Remember other people's relay lists as they land, so the next
    // reload routes the first page from facts it already has: one
    // batched write per ingest batch, never a full-cache rewrite per
    // event. Own list is excluded — it lives in user-state and gates
    // the self-routed wants.
    const stopRemember = store.watch({
      onIngest: (_keys, events) => {
        const account = getSelf().pubkey;
        if (!account) return;
        const relayLists = events.filter(
          (event) => event.kind === 10002 && event.pubkey !== account,
        );
        if (relayLists.length > 0) rememberRelayLists(account, relayLists);
      },
      onClear: () => undefined,
    });
    return () => {
      stopResolver();
      stopRemember();
      void persister.stop();
    };
  }, []);

  const routing = useRef<{ pubkey?: string; myRelays: readonly RelayEntry[]; discovery: readonly string[] } | undefined>(undefined);
  useEffect(() => {
    const prior = routing.current;
    setSelf({ pubkey, myRelays, discovery });
    routing.current = { pubkey, myRelays, discovery };
    // Our relay list moved after mount (synced, account switched): run
    // wants held waiting for it. Not on mount — the first flush belongs
    // to the children that declared their own wants.
    if (prior && (prior.pubkey !== pubkey || prior.myRelays !== myRelays || prior.discovery !== discovery)) {
      scheduler.reroute();
    }
  }, [pubkey, myRelays, discovery]);

  // Routing facts this account already learned go back into the store at
  // boot: the first page after a reload routes immediately instead of
  // waiting out the relay-list ladder, while the background refresh (the
  // relayList wants still re-ask) replaces anything that changed away.
  // Runs before the first flush — the 80ms debounce outlives this effect.
  useEffect(() => {
    if (!pubkey) return;
    store.restore(loadCachedRelayLists(pubkey).map((event) => ({ event, foundOn: [] })));
  }, [pubkey]);

  // Switching accounts changes where everything is looked up, so nothing
  // learned under the old one may count as fresh. Only staleness is reset:
  // effects run child-first, so wiping declared wants here would strand
  // whatever mounted below on a spinner it can never clear.
  const known = useRef(false);
  useEffect(() => {
    if (!known.current) {
      known.current = true;
      return;
    }
    scheduler.invalidate();
  }, [pubkey]);

  return <>{children}</>;
};

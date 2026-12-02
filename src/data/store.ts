import type { NostrEvent } from '@nostrify/nostrify';

/**
 * The event store: entity-keyed and normalized.
 *
 * This is what removes the duplication the app had when every hook owned
 * its own react-query cache entry — the same kind 0 was stored under three
 * different keys and fetched three times. Here an entity has exactly one
 * home, whoever asked for it and whichever relay delivered it.
 *
 * See `docs/data-layer.md` § Store.
 */

/**
 * `e:<id>` immutable events, `r:<kind>:<pubkey>` replaceable,
 * `a:<kind>:<pubkey>:<d>` addressable.
 */
export type EntityKey = string;

export const eventKey = (id: string): EntityKey => `event:${id}`;

export const replaceableKey = (kind: number, pubkey: string): EntityKey =>
  `replaceable:${kind}:${pubkey}`;

export const addressableKey = (kind: number, pubkey: string, d: string): EntityKey =>
  `addressable:${kind}:${pubkey}:${d}`;

/** NIP-01 kind ranges. */
export const isReplaceable = (kind: number): boolean =>
  kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000);

export const isAddressable = (kind: number): boolean => kind >= 30000 && kind < 40000;

export const isEphemeral = (kind: number): boolean => kind >= 20000 && kind < 30000;

/** The key an event is stored under, given its own kind. */
export const keyForEvent = (event: NostrEvent): EntityKey => {
  if (isReplaceable(event.kind)) return replaceableKey(event.kind, event.pubkey);
  if (isAddressable(event.kind)) {
    const d = event.tags.find(([name]) => name === 'd')?.[1] ?? '';
    return addressableKey(event.kind, event.pubkey, d);
  }
  return eventKey(event.id);
};

/**
 * What the store knows about one entity. `settledAt` is set when a fetch
 * for this entity finished, hit or miss — it is how a component tells
 * "still loading" from "asked, and it genuinely does not exist".
 *
 * The object reference is stable until something actually changes, which
 * `useSyncExternalStore` requires or it re-renders forever.
 */
export interface EntityState {
  readonly event?: NostrEvent;
  /** ms epoch of the last completed fetch for this entity. */
  readonly settledAt?: number;
  /** Relays this event came back from — the engagement relay set. */
  readonly foundOn?: readonly string[];
  /**
   * True while this event is a local optimistic copy awaiting its relay
   * confirmation. Set only by `ingestTentative`; cleared the moment the
   * same event (same id) arrives through normal ingest — the real note
   * replaces the tentative one and the flag drops. Entities without the
   * flag are settled truth, whatever their source.
   */
  readonly tentative?: boolean;
}


export interface TimeRange {
  since?: number;
  until?: number;
}

export interface StoreWatcher {
  onIngest(keys: readonly EntityKey[], events: readonly NostrEvent[]): void;
  onClear(): void;
}

/**
 * NIP-01 replaceable conflict rule: higher `created_at` wins; on a tie the
 * lexicographically lower id wins. Applied on ingest regardless of which
 * relay delivered which copy, so the outcome does not depend on arrival
 * order.
 */
export const supersedes = (incoming: NostrEvent, existing: NostrEvent): boolean => {
  if (incoming.created_at !== existing.created_at) {
    return incoming.created_at > existing.created_at;
  }
  return incoming.id < existing.id;
};

/** Tags whose target this event is a response to — replies, reactions, quotes. */
const REF_TAGS = new Set(['e', 'E', 'q']);

export interface EventStore {
  get(key: EntityKey): EntityState;
  getEvent(id: string): NostrEvent | undefined;
  getReplaceable(kind: number, pubkey: string): NostrEvent | undefined;
  getAddressable(kind: number, pubkey: string, d: string): NostrEvent | undefined;
  /** Every stored version of a replaceable event, newest-first — the
   * activity timeline (profile/follow/relay changes) reads this. */
  queryReplaceableHistory(kind: number, pubkey: string): NostrEvent[];
  /** Newest-first, for feed reads. */
  /**
   * Local optimistic ingest: publish a signed event into the store
   * before the relay confirms it, flagged `tentative`. It renders
   * immediately (dimmed) and is replaced by the real copy the moment
   * the subscription delivers the same id. Does not write to disk and
   * does not touch `foundOn` — this copy came from us, not a relay.
   */
  ingestTentative(events: readonly NostrEvent[]): void;
  queryByAuthors(authors: readonly string[], kinds: readonly number[], range?: TimeRange): NostrEvent[];
  /** Every stored event of this kind. Reverse lookups (followers) use this. */
  queryByKind(kind: number): NostrEvent[];
  /** How many entities of each class are held — the debug page's inventory. */
  summary(): { events: number; replaceable: number; addressable: number };
  /** Ids of events that reference the given id — replies, reactions, reposts. */
  getRefs(targetId: string): ReadonlySet<string>;
  ingest(events: readonly NostrEvent[], from: string): void;
  /**
   * Load records that already have their provenance — cold-start hydration.
   * Does not notify store-wide watchers, so the persister can restore
   * without immediately writing the same rows back to disk.
   */
  restore(records: readonly { event: NostrEvent; foundOn: readonly string[] }[]): void;
  /** Mark a fetch as finished for these entities, whether or not it found anything. */
  settle(keys: Iterable<EntityKey>, at?: number): void;
  /** Re-open a settled entity — the UI pends while the next fetch runs. */
  unsettle(key: EntityKey): void;
  subscribe(key: EntityKey, onChange: () => void): () => void;
  /**
   * Store-wide mutations. Persist uses this; per-key `subscribe` is for
   * the UI and would miss keys nobody is looking at yet.
   */
  watch(listener: StoreWatcher): () => void;
  /** Drop everything. Subscribers are told, so nothing renders stale data. */
  clear(): void;
}

const EMPTY_ENTITY: EntityState = Object.freeze({});

export const createStore = (): EventStore => {
  const entities = new Map<EntityKey, EntityState>();
  const listeners = new Map<EntityKey, Set<() => void>>();
  const watchers = new Set<StoreWatcher>();
  /** target id → ids of events referencing it. */
  const refs = new Map<string, Set<string>>();
  /** replaceable:kind:pubkey → every version seen, newest-first. */
  const replaceableHistory = new Map<EntityKey, NostrEvent[]>();
  /** kind → the events currently stored under it, by object identity —
   * the id alias stores the same object, so it adds nothing. Replaces
   * the O(store) scan `queryByKind` used to pay per call. */
  const byKind = new Map<number, Set<NostrEvent>>();

  const indexKind = (event: NostrEvent): void => {
    const set = byKind.get(event.kind) ?? new Set<NostrEvent>();
    set.add(event);
    byKind.set(event.kind, set);
  };

  const unindexKind = (event: NostrEvent): void => {
    const set = byKind.get(event.kind);
    if (!set) return;
    set.delete(event);
    if (set.size === 0) byKind.delete(event.kind);
  };
  /** A kind 5 removes its targets from the store — we published the
   * deletion request, so we drop our copy. Relays are the source of
   * truth: if a later query serves the event again, it re-enters the
   * store and shows. No tombstone, no second source of truth. */
  const applyDeletion = (event: NostrEvent, changed: Set<EntityKey>): void => {
    if (event.kind !== 5) return;
    for (const [name, target] of event.tags) {
      if (name !== 'e' || !target) continue;
      const victim = entities.get(eventKey(target))?.event;
      if (victim && victim.pubkey === event.pubkey) {
        entities.delete(eventKey(target));
        // Only regular events live solely at their id key; a replaceable's
        // kind-key copy survives deletion, so it stays in the index.
        if (keyForEvent(victim) === eventKey(target)) unindexKind(victim);
        changed.add(eventKey(target));
      }
    }
  };


  const notify = (keys: Iterable<EntityKey>): void => {
    for (const key of keys) {
      const subs = listeners.get(key);
      if (!subs) continue;
      for (const listener of [...subs]) listener();
    }
  };

  const notifyIngest = (keys: readonly EntityKey[], accepted: readonly NostrEvent[]): void => {
    if (keys.length === 0) return;
    for (const watcher of [...watchers]) watcher.onIngest(keys, accepted);
  };

  const indexRefs = (event: NostrEvent): EntityKey[] => {
    const targets: EntityKey[] = [];
    for (const [name, target] of event.tags) {
      if (!REF_TAGS.has(name) || !target) continue;
      const set = refs.get(target) ?? new Set<string>();
      const grew = !set.has(event.id);
      set.add(event.id);
      refs.set(target, set);
      if (grew) targets.push(eventKey(target));
    }
    return targets;
  };

  const put = (
    event: NostrEvent,
    foundOn: readonly string[],
    current: EntityState | undefined,
    tentative = false,
  ): { key: EntityKey; refs: EntityKey[] } | undefined => {
    const key = keyForEvent(event);
    if (isReplaceable(event.kind)) {
      const history = replaceableHistory.get(key) ?? [];
      if (!history.some((e) => e.id === event.id)) {
        history.push(event);
        history.sort((a, b) => b.created_at - a.created_at);
        replaceableHistory.set(key, history);
      }
    }
    // The real copy already holds this entity: an optimistic copy must not
    // overwrite or downgrade it, and a real arrival over a tentative copy
    // drops the flag (replacement is the whole point of the optimisation).
    if (current?.event && !supersedes(event, current.event)) {
      if (current.event.id === event.id) {
        const merged = [...new Set([...(current.foundOn ?? []), ...foundOn])];
        const flagsChanged = tentative ? false : current.tentative === true;
        if (merged.length !== (current.foundOn?.length ?? 0) || flagsChanged) {
          entities.set(key, {
            ...current,
            foundOn: merged,
            ...(tentative ? {} : { tentative: false }),
          });
          return { key, refs: [] };
        }
      }
      return undefined;
    }

    const merged = current?.event?.id === event.id
      ? [...new Set([...(current.foundOn ?? []), ...foundOn])]
      : [...foundOn];
    // A superseded copy leaves the kind index; the incoming one joins it.
    if (current?.event) unindexKind(current.event);
    indexKind(event);

    entities.set(key, {
      event,
      settledAt: current?.settledAt,
      foundOn: merged,
      ...(tentative ? { tentative: true } : {}),
    });
    // Replaceable/addressable events also live at their id key: opening a
    // note by id (the thread page) must find the feed's copy in the store
    // instead of re-resolving it from relays.
    const refs = indexRefs(event);
    const idKey = eventKey(event.id);
    if (idKey !== key) {
      const byId = entities.get(idKey);
      entities.set(idKey, {
        event,
        settledAt: byId?.settledAt,
        foundOn: merged,
        ...(tentative ? { tentative: true } : {}),
      });
      refs.push(idKey);
    }
    return { key, refs };
  };

  const ingest = (events: readonly NostrEvent[], from: string): void => {
    const changed = new Set<EntityKey>();
    const accepted: NostrEvent[] = [];

    const refTargets = new Set<EntityKey>();


    for (const event of events) {
      if (isEphemeral(event.kind)) continue;
      const result = put(event, [from], entities.get(keyForEvent(event)));
      if (!result) continue;
      changed.add(result.key);
      accepted.push(event);
      for (const ref of result.refs) refTargets.add(ref);
      applyDeletion(event, changed);
    }

    notify(changed);
    notify(refTargets);
    notifyIngest([...changed], accepted);
  };

  const ingestTentative = (events: readonly NostrEvent[]): void => {
    const changed = new Set<EntityKey>();
    const accepted: NostrEvent[] = [];
    const refTargets = new Set<EntityKey>();

    for (const event of events) {
      if (isEphemeral(event.kind)) continue;
      const result = put(event, [], entities.get(keyForEvent(event)), true);
      if (!result) continue;
      changed.add(result.key);
      accepted.push(event);
      for (const ref of result.refs) refTargets.add(ref);
    }

    notify(changed);
    notify(refTargets);
    notifyIngest([...changed], accepted);
  };

  const restore = (records: readonly { event: NostrEvent; foundOn: readonly string[] }[]): void => {
    const changed = new Set<EntityKey>();

    const refTargets = new Set<EntityKey>();

    for (const { event, foundOn } of records) {
      if (isEphemeral(event.kind)) continue;
      const result = put(event, foundOn, entities.get(keyForEvent(event)));
      if (!result) continue;
      changed.add(result.key);
      for (const ref of result.refs) refTargets.add(ref);
      applyDeletion(event, changed);
    }
    notify(changed);
    notify(refTargets);
  };

  const get = (key: EntityKey): EntityState => entities.get(key) ?? EMPTY_ENTITY;

  const settle = (keys: Iterable<EntityKey>, at: number = Date.now()): void => {
    const changed = new Set<EntityKey>();
    for (const key of keys) {
      const current = get(key);
      if (current.settledAt === at) continue;
      entities.set(key, { ...current, settledAt: at });
      changed.add(key);
    }
    notify(changed);
  };

  /** Re-open a settled entity: the next fetch is in flight and the UI
   *  should pend again rather than show a stale miss. */
  const unsettle = (key: EntityKey): void => {
    const current = get(key);
    if (current.settledAt === undefined) return;
    entities.set(key, { ...current, settledAt: undefined });
    notify(new Set([key]));
  };

  const clear = (): void => {
    const held = [...entities.keys()];
    entities.clear();
    refs.clear();
    replaceableHistory.clear();
    byKind.clear();
    notify(held);
    for (const watcher of [...watchers]) watcher.onClear();
  };

  return {
    get,
    ingest,
    ingestTentative,
    restore,
    settle,
    unsettle,
    watch: (listener) => {
      watchers.add(listener);
      return () => watchers.delete(listener);
    },
    clear,

    getEvent: (id) => get(eventKey(id)).event,

    getReplaceable: (kind, pubkey) => get(replaceableKey(kind, pubkey)).event,

    getAddressable: (kind, pubkey, d) => get(addressableKey(kind, pubkey, d)).event,
    queryReplaceableHistory: (kind, pubkey) => {
      const out = replaceableHistory.get(replaceableKey(kind, pubkey)) ?? [];
      return [...out].sort((a, b) => b.created_at - a.created_at);
    },

    queryByAuthors: (authors, kinds, range = {}) => {
      const wanted = new Set(authors);
      const wantedKinds = new Set(kinds);
      const out: NostrEvent[] = [];

      for (const { event } of entities.values()) {
        if (!event) continue;
        if (!wanted.has(event.pubkey) || !wantedKinds.has(event.kind)) continue;
        if (range.since !== undefined && event.created_at < range.since) continue;
        if (range.until !== undefined && event.created_at > range.until) continue;
        out.push(event);
      }

      return out.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
    },

    queryByKind: (kind) => [...(byKind.get(kind) ?? [])],
    summary: () => {
      let events = 0;
      let replaceable = 0;
      let addressable = 0;
      const seen = new Set<string>();
      for (const [key, state] of entities) {
        if (!state.event || seen.has(state.event.id)) continue;
        // the id alias is a lookup aid, not a second entity
        seen.add(state.event.id);
        if (key.startsWith('event:')) events += 1;
        else if (key.startsWith('replaceable:')) replaceable += 1;
        else if (key.startsWith('addressable:')) addressable += 1;
      }
      return { events, replaceable, addressable };
    },
    getRefs: (targetId) => refs.get(targetId) ?? new Set<string>(),

    subscribe: (key, onChange) => {
      const subs = listeners.get(key) ?? new Set<() => void>();
      subs.add(onChange);
      listeners.set(key, subs);

      return () => {
        const current = listeners.get(key);
        if (!current) return;
        current.delete(onChange);
        if (current.size === 0) listeners.delete(key);
      };
    },
  };
};

/** The app's store. Tests build their own with `createStore()`. */
export const store: EventStore = createStore();

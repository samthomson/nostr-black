import type { NostrEvent, NostrFilter } from '@nostrify/nostrify';
import { nowSec } from '@/lib/timestamp';
import { getMaxConnections, queryRelayResult, type RelayResult } from '@/net/net';
import { store, eventKey, type EventStore } from '@/data/store';
import { routingContext } from '@/data/context';
import { MAX_FILTER_AUTHORS, relayPlan, type RoutingContext } from '@/data/routing';
import { createSlotLimiter, type Lane, type SlotLimiter } from '@/data/slots';
import { byRecency, sealPage, type RelayResponse, type SealedPage } from './seal';
import { rankRelays, yieldOf, type RelayYield } from './rank';
import type { FeedSpec } from './spec';

/**
 * The feed engine.
 *
 * Every fetch reaches every relay the feed can name — all of each follow's
 * write relays, or the whole configured list — because a note the reader
 * never hears about is the one failure a feed cannot explain away. A relay
 * that has served this feed is read in full; one that never has is merely
 * checked, small and rarely, until the day it answers. The ranking
 * (`rank.ts`) only decides who is asked first: the first wave makes the
 * page, the rest keep arriving and slot into place afterwards.
 *
 * A page is a window of time, fixed when it seals, and its contents are
 * ordered by time and stay that way. A note that arrives late goes between
 * its time neighbours; above the top it joins the new-notes buffer; below
 * the last page it waits for the next one. Backwards pagination walks
 * `until` down from the completeness watermark; forwards is a poll.
 *
 * See `docs/data-layer.md` § Ordering and § Outbox waves.
 */

export interface FeedPage {
  /** Newest first, by time, always — a late arrival slots in between. */
  events: NostrEvent[];
  /** Everything at or above this timestamp is complete. */
  floor: number;
  /** The time this page is a window on. A late note lands here iff it falls inside. */
  window: { since: number; until: number };
  sealedAt: number;
  /**
   * Metadata wants for this page have settled or the deadline expired.
   * The next page does not dispatch until this is true.
   */
  hydrated: boolean;
}

export interface FeedState {
  /** Newest page first. */
  pages: readonly FeedPage[];
  /** Newer than `ceiling`, held back until the reader asks for them. */
  pending: readonly NostrEvent[];
  /** Newest `created_at` currently rendered. */
  ceiling: number;
  /** The next `until`. */
  cursor: number;
  loading: boolean;
  exhausted: boolean;
  /**
   * Completed `loadMore` calls since the last reset. Zero means untried,
   * which is not the same as tried-and-empty: a caller that cannot tell
   * them apart will retry forever against authors nobody can route to.
   */
  attempts: number;
  /** Relays that missed the first wave's deadline during the most recent page. */
  degraded: readonly string[];
}

export interface FeedEngine {
  getState(): FeedState;
  subscribe(onChange: () => void): () => void;
  /**
   * Seal a first page from whatever the store already holds — cold start.
   * Does not claim completeness: the cursor stays at now so the first
   * network fetch is the live top, not "older than this disk sample".
   * Returns whether anything was shown.
   */
  hydrateFromStore(): boolean;
  /** Fetch and seal the next page downwards. */
  loadMore(): Promise<void>;
  /** Look for anything newer than the ceiling and buffer it. */
  poll(): Promise<void>;
  /** Move the buffer into a page at the top. */
  acceptPending(): void;
  /** Unblock the next page. Called when hydration settles or times out. */
  markHydrated(): void;
  reset(): void;
  /** Put whatever the store holds into the place its time dictates. */
  absorbStore(): void;
}

export const PAGE_LIMIT = 50;

/** Per relay, per page. The page size, so one relay can still cover it alone. */
const LIMIT_PER_RELAY = PAGE_LIMIT;

/** Per relay, per poll. One more than a page: a gap wider than a page must
 * come back as visibly wider, or it would be stitched with a hole. */
const POLL_LIMIT = PAGE_LIMIT + 1;

/** The relays a page waits for before it shows — at most this many, and
 * never more than the pool's connection budget, or the ones past it would
 * wait for a slot until the page had sealed. Everyone else follows. */
export const WAVE = 12;

/** A relay that never finished a REQ — preempted, or too slow — is asked
 * this many more times for the same window before it is left to the next. */
export const REASKS = 2;

/** Late answers land in bursts; one reconcile pass per burst. */
export const RECONCILE_MS = 150;

/**
 * A relay that has never served this feed is checked, not read: a small
 * ask, enough to learn whether it carries anything. A check that comes
 * back full is promoted to a proper read at once — and from then on the
 * relay has served the feed, so every later sweep reads it in full.
 */
export const PROBE_LIMIT = 5;

/** ...and an empty check is not repeated on every page: the relay is
 * looked at again later, so a feed that starts posting there is found. */
export const PROBE_EVERY_MS = 30 * 60_000;

const NOW = nowSec;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

const emptyState = (): FeedState => ({
  pages: [],
  pending: [],
  ceiling: 0,
  cursor: NOW(),
  loading: false,
  exhausted: false,
  attempts: 0,
  degraded: [],
});

/** A wave: relay url → the authors it is asked about. */
type Wave = Map<string, string[]>;

export interface EngineDeps {
  target?: EventStore;
  context?: () => RoutingContext;
  limiter?: SlotLimiter;
  query?: typeof queryRelayResult;
  /**
   * How long a wave waits from the last REQ sent, not from the first
   * answer. Zero waits for every relay. Default is 8s so a dead outbox
   * cannot hold the page for minutes.
   */
  pageWaitMs?: number;
}

export const createFeedEngine = (spec: FeedSpec, deps: EngineDeps = {}): FeedEngine => {
  const target = deps.target ?? store;
  const context = deps.context ?? routingContext;
  const limiter = deps.limiter ?? createSlotLimiter();
  const query = deps.query ?? queryRelayResult;
  const pageWaitMs = deps.pageWaitMs ?? 8_000;

  let state = emptyState();
  /** Ids on screen across all pages, kept incrementally — a Set rebuilt
   * over every page on every seal/poll grew with scroll depth. */
  let renderedIds = new Set<string>();
  const listeners = new Set<() => void>();
  /** Relays checked and found empty, with when. A relay with nothing to
   * show yet is asked after every relay that has served this feed, and
   * no more often than `PROBE_EVERY_MS`. */
  const checked = new Map<string, number>();
  /** Sweeps in flight. A reset abandons them: their windows are gone. */
  const sweeps = new Set<AbortController>();
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;

  const set = (next: Partial<FeedState>): void => {
    state = { ...state, ...next };
    for (const listener of [...listeners]) listener();
  };

  /** A wave is no wider than the connections the pool holds at once. */
  const waveWidth = (): number => Math.max(1, Math.min(WAVE, getMaxConnections()));

  /**
   * The relays this feed can name, in the order they are asked, and what
   * each has served before. Outbox mode asks each author only where they
   * declared they publish; the other modes ask the configured list for
   * everyone. Nobody is left out; `rank.ts` only puts whoever served this
   * feed most recently first.
   */
  const ranked = (ctx: RoutingContext): { relays: Wave; served: RelayYield } => {
    const authors = [...spec.authors()];
    if (authors.length === 0) return { relays: new Map(), served: new Map() };

    const groups = spec.routing === 'explicit'
      ? new Map<string, readonly string[]>((spec.relays ?? []).map((url) => [url, authors]))
      : relayPlan({ kind: 'manyAuthors', authors }, ctx).tiers[0]?.groups ?? new Map<string, readonly string[]>();

    const served = yieldOf(
      target.queryByAuthors(authors, spec.kinds()),
      (event) => target.get(eventKey(event.id)).foundOn ?? [],
    );
    return { relays: rankRelays(groups, served, new Set(checked.keys())), served };
  };

  /**
   * Ask every relay in the ranking for one window of time. The first wave
   * runs in the caller's lane and the page waits for it; everyone else
   * runs in the background, preemptible, and reports through `onLate` as
   * they land — before or after the page has sealed.
   *
   * The wave's window closes `pageWaitMs` after the last REQ was sent, so
   * a job that waited for a slot still gets its whole window, but never
   * later than twice the wait from the wave's start. Nobody answering at
   * all earns the full double window: over Tor the first circuit is what
   * is slow, not the relay.
   *
   * Resolves to the first wave's answers, with every relay that stayed
   * silent by then marked unanswered.
   */
  const sweep = async (
    ctx: RoutingContext,
    window: Pick<NostrFilter, 'until' | 'since'>,
    lane: Lane,
    limit: number,
    onLate: () => void,
  ): Promise<RelayResponse[]> => {
    // An empty kind set can match nothing. Asking anyway sends an
    // ambiguous `kinds: []` REQ — some relays read that as "no
    // constraint" and answer with everything.
    if (spec.kinds().length === 0) return [];

    const { relays, served } = ranked(ctx);
    const ordered = [...relays];
    const opening = new Set(ordered.slice(0, waveWidth()).map(([url]) => url));
    const abort = new AbortController();
    sweeps.add(abort);

    const first: RelayResult[] = [];
    /** First-wave REQs not yet answered — what the page waits for. */
    let outstanding = 0;
    /** Set once the page stopped waiting: answers after this are late, even the first wave's. */
    let closed = false;
    let lastSentAt = Date.now();
    /** Wakes the waiting wave: a send or an answer moves its deadline. */
    let wake: (() => void) | undefined;
    const nudge = (): void => {
      wake?.();
      wake = undefined;
    };

    const ask = (url: string, authors: string[], jobLane: Lane, preemptible: boolean, attempt: number, size: number): void => {
      const awaited = opening.has(url) && attempt === 0;
      for (const slice of chunk(authors, MAX_FILTER_AUTHORS)) {
        if (awaited) outstanding += 1;
        void (async () => {
          const release = await limiter.acquire(jobLane);
          if (abort.signal.aborted) {
            release();
            if (awaited) {
              outstanding -= 1;
              nudge();
            }
            return;
          }
          lastSentAt = Date.now();
          nudge();
          try {
            const response = await query(url, [{
              kinds: [...spec.kinds()],
              authors: slice,
              limit: size,
              ...window,
            }], {
              signal: abort.signal,
              preemptible,
              ...(pageWaitMs > 0 ? { timeoutMs: pageWaitMs } : {}),
            });
            target.ingest(response.events, url);
            if (awaited && !closed) first.push(response);
            else onLate();
            if (size < limit && response.events.length >= size) {
              // The check came back full: this relay carries the feed after all. Read it properly, now.
              ask(url, slice, 'background', true, 0, limit);
            } else if (!response.eose && !response.refused && attempt < REASKS) {
              // No EOSE and no refusal: the relay never finished — preempted, or too slow.
              // The window asks it again before giving up on it.
              ask(url, slice, 'background', true, attempt + 1, size);
            }
          } finally {
            release();
            if (awaited) {
              outstanding -= 1;
              nudge();
            }
          }
        })().catch((error: unknown) => console.error('[feed] sweep request failed:', error));
      }
    };
    const now = Date.now();
    ordered.forEach(([url, authors]) => {
      const first = opening.has(url);
      // A relay that has served this feed is read in full every time. One that never has is
      // only checked — small, and at most every PROBE_EVERY_MS — until the day it answers.
      const reading = first || (served.get(url) ?? 0) > 0;
      if (!reading) {
        const last = checked.get(url);
        if (last !== undefined && now - last < PROBE_EVERY_MS) return;
        checked.set(url, now);
      }
      ask(url, authors, first ? lane : 'background', !first, 0, reading ? limit : PROBE_LIMIT);
    });

    const waveStart = lastSentAt;
    while (outstanding > 0) {
      const outer = waveStart + 2 * pageWaitMs;
      const closesAt = first.length === 0 ? outer : Math.min(outer, lastSentAt + pageWaitMs);
      // No wait configured: only every answer closes the wave.
      const remaining = pageWaitMs <= 0 ? Infinity : closesAt - Date.now();
      if (remaining <= 0) break;
      const progressed = new Promise<'progress'>((resolve) => {
        wake = () => resolve('progress');
      });
      await (remaining === Infinity ? progressed : Promise.race([progressed, sleep(remaining)]));
      wake = undefined;
    }
    closed = true;

    const answered = new Set(first.map((response) => response.url));
    return [
      ...first,
      ...[...opening]
        .filter((url) => !answered.has(url))
        .map((url) => ({ url, events: [], eose: false })),
    ];
  };

  /** A relay may answer with anyone — and may ignore a kinds filter it
   * doesn't like (an empty kinds list reads as "no constraint" on some
   * relays). The spec decides what counts: author AND kind. */
  const onlySpecEvents = (responses: RelayResponse[]): RelayResponse[] => {
    const authors = new Set(spec.authors());
    const kinds = new Set(spec.kinds());
    return responses.map((r) => ({
      ...r,
      events: r.events.filter((e) => authors.has(e.pubkey) && kinds.has(e.kind)),
    }));
  };

  const hydrateFromStore = (): boolean => {
    if (state.pages.length > 0) return false;
    const authors = spec.authors();
    if (authors.length === 0) return false;

    const events = target.queryByAuthors(authors, spec.kinds()).slice(0, PAGE_LIMIT);
    if (events.length === 0) return false;

    const oldest = events[events.length - 1].created_at;
    const newest = events[0].created_at;
    renderedIds = new Set(events.map((e) => e.id));
    set({
      pages: [{
        events,
        floor: oldest,
        window: { since: oldest, until: newest },
        sealedAt: 0,
        hydrated: true,
      }],
      ceiling: newest,
      // Live top, not "older than this disk sample". Walking down from a
      // 5-day-old seed would skip everyone who posted since.
      cursor: NOW(),
      attempts: 1,
    });
    return true;
  };

  /**
   * Where the next page starts, and whether there is one. A clipped page
   * continues at its oldest note; a page with a watermark continues just
   * under it.
   *
   * When every answering relay ran dry the watermark is -Infinity, and a
   * relay that stayed silent leaves the end unproven — so the cursor steps
   * down to the oldest note on screen, and a re-ask from there that brings
   * nothing is the end. It never becomes -Infinity: that serialises as
   * `until: null`, relays ignore it, and the "next" page comes back as the
   * newest all over again — under everything already shown.
   */
  const step = (
    page: SealedPage,
    events: readonly NostrEvent[],
    clipped: boolean,
  ): Pick<FeedState, 'cursor' | 'exhausted'> => {
    const oldest = events.at(-1)?.created_at ?? state.pages.at(-1)?.events.at(-1)?.created_at;
    if (events.length > 0 && clipped && oldest !== undefined) return { cursor: oldest, exhausted: false };
    if (page.exhausted) return { cursor: state.cursor, exhausted: true };
    if (page.floor !== Number.NEGATIVE_INFINITY) return { cursor: page.floor - 1, exhausted: false };
    if (events.length > 0 && oldest !== undefined) return { cursor: oldest, exhausted: false };
    return { cursor: state.cursor, exhausted: true };
  };

  const applySealed = (page: SealedPage, replace: boolean, until: number, sealedAt: number): void => {
    if (page.responded === 0) {
      set({ degraded: page.degraded });
      return;
    }

    const already = replace ? new Set<string>() : renderedIds;
    const eligible = page.events.filter((e) => !already.has(e.id));
    const events = eligible.slice(0, PAGE_LIMIT);
    const clipped = eligible.length > events.length;
    const oldest = events.at(-1)?.created_at ?? Number.NEGATIVE_INFINITY;
    const next: FeedPage = {
      events,
      floor: page.floor,
      window: { since: oldest, until },
      sealedAt,
      hydrated: false,
    };
    if (events.length > 0) {
      if (replace) renderedIds.clear();
      for (const e of events) renderedIds.add(e.id);
    }

    set({
      pages: events.length > 0
        ? (replace ? [next] : [...state.pages, next])
        : state.pages,
      ceiling: events.length > 0
        ? Math.max(replace ? 0 : state.ceiling, ...events.map((e) => e.created_at))
        : state.ceiling,
      ...step(page, events, clipped),
      degraded: page.degraded,
    });
  };

  /**
   * Everything on screen came from disk, or was stacked on top of what
   * did. Nothing here claims completeness: the first page the network
   * answers replaces the whole stack, so nothing newer is ever appended
   * below it.
   */
  const provisional = (): boolean => state.pages.every((page) => page.sealedAt === 0);

  const loadMore = async (): Promise<void> => {
    if (state.loading || state.exhausted) return;
    set({ loading: true });

    try {
      const ctx = context();
      const preview = provisional();
      // Later pages' own wave is prefetch, so a page being scrolled toward
      // cannot sit on the interactive slots that counts and clicks need.
      const lane: Lane = preview ? 'interactive' : 'prefetch';
      const until = state.cursor;
      const responses = onlySpecEvents(await sweep(ctx, { until }, lane, LIMIT_PER_RELAY, reconcileSoon));
      applySealed(sealPage(responses, LIMIT_PER_RELAY), preview, until, Date.now());
    } finally {
      set({ attempts: state.attempts + 1, loading: false });
    }
  };

  /**
   * Pull store events above the ceiling into pending (or onto a disk seed).
   * Returns true when the gap is too large to stitch — caller resets.
   */
  const absorbNewerFromStore = (): boolean => {
    const authors = spec.authors();
    if (authors.length === 0 || state.ceiling === 0) return false;

    const already = renderedIds;
    const buffered = new Set(state.pending.map((e) => e.id));
    const fresh = target
      .queryByAuthors(authors, spec.kinds(), { since: state.ceiling + 1 })
      .filter((event) => !already.has(event.id) && !buffered.has(event.id));
    if (fresh.length === 0) return false;

    if (state.pending.length + fresh.length > PAGE_LIMIT) return true;

    const incoming = [...state.pending, ...fresh].sort(byRecency);
    if (provisional()) {
      // Onto a seed there is no reading position yet: straight on screen.
      for (const e of incoming) renderedIds.add(e.id);
      set({
        pages: [{
          events: incoming,
          floor: incoming[incoming.length - 1].created_at,
          window: { since: incoming[incoming.length - 1].created_at, until: incoming[0].created_at },
          sealedAt: 0,
          hydrated: true,
        }, ...state.pages],
        pending: [],
        ceiling: incoming[0].created_at,
      });
      return false;
    }

    set({ pending: incoming });
    return false;
  };

  /**
   * Put everything the store holds into the place its time dictates:
   * above the top into the new-notes buffer, inside a shown window
   * between its time neighbours. Under a short last page there is
   * nothing on screen yet, so older notes extend it in order until it is
   * a full page; past that they wait for the next one. Order never
   * changes — a page only ever grows.
   */
  const reconcile = (): void => {
    if (state.pages.length === 0) return;
    if (absorbNewerFromStore()) {
      reset();
      void loadMore();
      return;
    }

    const lastAt = state.pages.length - 1;
    const last = state.pages[lastAt]!;
    const late = new Map<number, NostrEvent[]>();
    const below: NostrEvent[] = [];
    for (const event of target.queryByAuthors(spec.authors(), spec.kinds())) {
      if (renderedIds.has(event.id)) continue;
      // Above the top is the new-notes buffer's, never a page's.
      if (event.created_at > state.ceiling) continue;
      const at = state.pages.findIndex(
        (page) => page.window.since <= event.created_at && event.created_at <= page.window.until,
      );
      if (at >= 0) late.set(at, [...(late.get(at) ?? []), event]);
      else if (event.created_at < last.window.since) below.push(event);
    }

    // The store answers newest first, so what extends the page is its newest arrivals.
    const room = PAGE_LIMIT - last.events.length - (late.get(lastAt)?.length ?? 0);
    if (room > 0 && below.length > 0) {
      late.set(lastAt, [...(late.get(lastAt) ?? []), ...below.slice(0, room)]);
      below.splice(0, room);
    }
    if (late.size === 0) {
      if (below.length > 0 && state.exhausted) set({ exhausted: false });
      return;
    }

    set({
      pages: state.pages.map((page, at) => {
        const arrivals = late.get(at);
        if (!arrivals) return page;
        for (const event of arrivals) renderedIds.add(event.id);
        const events = [...page.events, ...arrivals].sort(byRecency);
        return { ...page, events, window: { since: events.at(-1)!.created_at, until: page.window.until } };
      }),
      // Notes arrived from relays the page did not wait for, and may still be
      // arriving under it: the end is not proven again until they stop.
      exhausted: false,
    });
  };

  const reconcileSoon = (): void => {
    if (reconcileTimer !== undefined) return;
    reconcileTimer = setTimeout(() => {
      reconcileTimer = undefined;
      reconcile();
    }, RECONCILE_MS);
  };

  const poll = async (): Promise<void> => {
    if (state.loading || state.pages.length === 0) return;

    const ctx = context();
    await sweep(ctx, { since: state.ceiling + 1 }, 'background', POLL_LIMIT, reconcileSoon);
    if (absorbNewerFromStore()) {
      reset();
      await loadMore();
      return;
    }
    reconcile();
  };

  const acceptPending = (): void => {
    if (state.pending.length === 0) return;

    const events = [...state.pending].sort(byRecency);
    for (const e of events) renderedIds.add(e.id);

    set({
      pages: [{
        events,
        floor: events[events.length - 1].created_at,
        window: { since: events[events.length - 1].created_at, until: events[0].created_at },
        sealedAt: Date.now(),
        hydrated: true,
      }, ...state.pages],
      pending: [],
      ceiling: Math.max(state.ceiling, events[0].created_at),
    });
  };

  const reset = (): void => {
    for (const abort of sweeps) abort.abort();
    sweeps.clear();
    clearTimeout(reconcileTimer);
    reconcileTimer = undefined;
    state = emptyState();
    renderedIds = new Set<string>();
    for (const listener of [...listeners]) listener();
  };

  return {
    getState: () => state,
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    hydrateFromStore,
    absorbStore: reconcile,
    markHydrated: () => {
      const last = state.pages.at(-1);
      if (!last || last.hydrated) return;
      set({
        pages: state.pages.map((page, i) =>
          i === state.pages.length - 1 ? { ...page, hydrated: true } : page),
      });
    },
    loadMore,
    poll,
    acceptPending,
    reset,
  };
};

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent, NostrFilter } from '@nostrify/nostrify';
import type { RelayList } from '@/lib/outbox';
import type { RoutingContext } from './routing';

const queryRelay = vi.fn<(url: string, filters: NostrFilter[]) => Promise<NostrEvent[]>>();
vi.mock('@/net/net', () => ({ queryRelay: (...args: unknown[]) => queryRelay(...(args as [string, NostrFilter[]])) }));

const { createScheduler, wantEntity } = await import('./scheduler');
const { createStore } = await import('./store');
const { createSlotLimiter } = await import('./slots');

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const ME = 'e'.repeat(64);

const profileEvent = (pubkey: string, name: string): NostrEvent => ({
  id: pubkey.slice(0, 63) + '0',
  pubkey,
  created_at: 1000,
  kind: 0,
  tags: [],
  content: JSON.stringify({ name }),
  sig: 'c'.repeat(128),
});

const relayListEvent = (pubkey: string, write: string[]): NostrEvent => ({
  id: pubkey.slice(0, 63) + '1',
  pubkey,
  created_at: 1000,
  kind: 10002,
  tags: write.map((url) => ['r', url, 'write']),
  content: '',
  sig: 'c'.repeat(128),
});

/** A routing world with no author relay lists unless seeded. */
const world = (over: Partial<RoutingContext> = {}) => {
  const lists = new Map<string, RelayList>();
  const ctx: RoutingContext = {
    mode: 'outbox',
    pubkey: ME,
    myRelays: [{ url: 'wss://mine/', read: true, write: true }],
    discovery: ['wss://discovery/'],
    authorRelays: { get: (pubkey) => lists.get(pubkey) },
    ...over,
  };
  return { ctx, lists };
};

const build = (over: Partial<RoutingContext> = {}) => {
  const { ctx, lists } = world(over);
  const store = createStore();
  const scheduler = createScheduler(store, () => ctx, createSlotLimiter());
  return { scheduler, store, lists, ctx };
};

/** What went to each relay: url → the author sets it was asked about. */
const asked = () =>
  queryRelay.mock.calls.map(([url, filters]) => ({
    url,
    kinds: filters[0].kinds,
    authors: [...(filters[0].authors ?? [])].sort(),
  }));

/** Only the requests for one kind — a profile batch also trails relay-list lookups. */
const askedFor = (kind: number) => asked().filter((a) => a.kinds?.includes(kind));

beforeEach(() => {
  queryRelay.mockReset();
  queryRelay.mockResolvedValue([]);
});

describe('coalescing', () => {
  it('collapses many wants for the same pubkey into one request', async () => {
    const { scheduler } = build();

    for (let i = 0; i < 50; i += 1) scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    expect(askedFor(0)).toEqual([{ url: 'wss://mine/', kinds: [0], authors: [ALICE] }]);
  });

  it('merges different pubkeys into a single filter per relay', async () => {
    const { scheduler } = build();

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    scheduler.want({ type: 'profile', pubkey: BOB }, 'interactive');
    await scheduler.flush();

    expect(askedFor(0)).toEqual([{ url: 'wss://mine/', kinds: [0], authors: [ALICE, BOB].sort() }]);
  });

  it('does not re-request something already satisfied', async () => {
    const { scheduler } = build();

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();
    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    expect(askedFor(0)).toHaveLength(1);
  });

  it('does not queue a want that is already in flight', async () => {
    const { scheduler } = build();
    let release: (events: NostrEvent[]) => void = () => {};
    queryRelay.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    const first = scheduler.flush();

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    release([]);
    await first;
    await scheduler.flush();

    expect(askedFor(0)).toHaveLength(1);
  });

  it('forgets a want that was dropped before the batch went out', async () => {
    const { scheduler } = build();

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    scheduler.want({ type: 'profile', pubkey: BOB }, 'interactive');
    scheduler.drop({ type: 'profile', pubkey: BOB });
    await scheduler.flush();

    expect(askedFor(0)).toEqual([{ url: 'wss://mine/', kinds: [0], authors: [ALICE] }]);
  });

  it('re-asks a misrouted profile miss at the outbox once the relay list lands', async () => {
    const { scheduler, lists } = build();

    // Flush 1: ALICE has no relay list, so the kind-0 ask goes to mine
    // and misses. Their kind 10002 lands right after (the background
    // relay-list want's answer ingested between flushes).
    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();
    lists.set(ALICE, { read: [], write: ['wss://alice/'] });

    // Flush 2: the mounted hook re-declares the want — the retry
    // bypasses the freshness window and routes to their outbox.
    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    expect(askedFor(0)).toContainEqual({ url: 'wss://alice/', kinds: [0], authors: [ALICE] });
  });
  it('caps the misrouted re-ask at two attempts', async () => {
    const { scheduler, lists } = build();

    // Flush 1: misrouted ask on mine. Then the list lands. Each later
    // flush re-declares the want (as a mounted hook does on rerender);
    // awaitingRoute keeps re-asking until its two retries are spent.
    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();
    lists.set(ALICE, { read: [], write: ['wss://alice/'] });

    for (let round = 0; round < 5; round += 1) {
      scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
      await scheduler.flush();
    }

    // 1 misrouted ask + 2 retries; rounds beyond the cap dedupe like any
    // satisfied want.
    expect(askedFor(0)).toHaveLength(3);
  });

  it('splits an oversized author list rather than sending one huge filter', async () => {
    const { scheduler } = build();

    for (let i = 0; i < 450; i += 1) {
      scheduler.want({ type: 'profile', pubkey: i.toString(16).padStart(64, '0') }, 'prefetch');
    }
    await scheduler.flush();

    const sizes = askedFor(0).map((a) => a.authors.length).sort((a, b) => b - a);
    expect(sizes).toEqual([200, 200, 50]);
  });
});

describe('outbox routing', () => {
  it('asks an author\'s own write relays when their relay list is known', async () => {
    const { scheduler, lists } = build();
    lists.set(ALICE, { read: [], write: ['wss://alice/'] });

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    expect(askedFor(0)).toEqual([{ url: 'wss://alice/', kinds: [0], authors: [ALICE] }]);
  });

  it('falls back to our own relays for an author we cannot route yet', async () => {
    const { scheduler } = build();

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    expect(askedFor(0)).toEqual([{ url: 'wss://mine/', kinds: [0], authors: [ALICE] }]);
  });

  it('queues the relay list for an unroutable author so the next lookup is outbox-correct', async () => {
    const { scheduler } = build();

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();
    queryRelay.mockClear();
    await scheduler.flush();

    expect(asked().map((a) => a.url).sort()).toEqual(['wss://discovery/', 'wss://mine/']);
  });

  it('splits a mixed batch by what it can route, one request per relay', async () => {
    const { scheduler, lists } = build();
    lists.set(ALICE, { read: [], write: ['wss://alice/'] });

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    scheduler.want({ type: 'profile', pubkey: BOB }, 'interactive');
    await scheduler.flush();

    expect(askedFor(0).sort((a, b) => a.url.localeCompare(b.url))).toEqual([
      { url: 'wss://alice/', kinds: [0], authors: [ALICE] },
      { url: 'wss://mine/', kinds: [0], authors: [BOB] },
    ]);
  });

  it("looks for someone else's relay list on discovery too — a personal read relay would strand every followee", async () => {
    const { scheduler } = build();

    scheduler.want({ type: 'relayList', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    expect(asked().map((a) => a.url).sort()).toEqual(['wss://discovery/', 'wss://mine/']);
  });

  it('bootstraps our own identity against discovery as well as our relays', async () => {
    const { scheduler } = build();

    scheduler.want({ type: 'profile', pubkey: ME }, 'interactive');
    await scheduler.flush();

    expect(askedFor(0).map((a) => a.url).sort()).toEqual(['wss://discovery/', 'wss://mine/']);
    expect(askedFor(0).every((a) => a.authors[0] === ME)).toBe(true);
  });

  it('asks a relay only about the authors that declared it', async () => {
    const { scheduler, lists } = build();
    lists.set(ALICE, { read: [], write: ['wss://shared/', 'wss://alice/'] });
    lists.set(BOB, { read: [], write: ['wss://shared/'] });

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    scheduler.want({ type: 'profile', pubkey: BOB }, 'interactive');
    await scheduler.flush();

    const byUrl = new Map(askedFor(0).map((a) => [a.url, a.authors]));
    expect(byUrl.get('wss://shared/')).toEqual([ALICE, BOB].sort());
    expect(byUrl.get('wss://alice/')).toEqual([ALICE]);
  });
});

describe('profiles served first (outbox)', () => {
  const noteBy = (pubkey: string): NostrEvent => ({
    id: pubkey.slice(0, 63) + '9', pubkey, created_at: 1000, kind: 1, tags: [], content: '', sig: 'c'.repeat(128),
  });
  /** ALICE declares four write relays; one of them already served a note of hers. */
  const served = () => {
    const world = build();
    world.lists.set(ALICE, { read: [], write: ['wss://a1/', 'wss://a2/', 'wss://served/'] });
    world.store.ingest([noteBy(ALICE)], 'wss://served/');
    return world;
  };

  it('asks an author’s profile where their notes were already found, not their whole write list', async () => {
    const { scheduler } = served();
    queryRelay.mockImplementation(async (url, filters) =>
      url === 'wss://served/' && filters[0].kinds?.includes(0) ? [profileEvent(ALICE, 'alice')] : []);

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();
    await scheduler.flush();

    expect(askedFor(0)).toEqual([{ url: 'wss://served/', kinds: [0], authors: [ALICE] }]);
  });

  it('widens to the whole write list when those relays carry the notes but not the profile', async () => {
    const { scheduler } = served();

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();
    expect(askedFor(0).map((a) => a.url)).toEqual(['wss://served/']);

    // Every relay answered and the profile is still missing: one ask at the rest of the list.
    await scheduler.flush();
    expect(askedFor(0).map((a) => a.url).sort()).toEqual(['wss://a1/', 'wss://a2/', 'wss://served/', 'wss://served/']);
  });

  it('does not widen while the relay that served them is still silent — only once it answers empty', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler } = served();
      let answers = false;
      queryRelay.mockImplementation(() => (answers ? Promise.resolve([]) : new Promise(() => {})));

      scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
      const run = scheduler.flush();
      await vi.advanceTimersByTimeAsync(16_000);
      await run;
      // The relay hung past the lane deadline: that is a retry, not a miss.
      expect(askedFor(0)).toHaveLength(1);
      expect(askedFor(0).every((a) => a.url === 'wss://served/')).toBe(true);

      // The retry (2s later) is answered, and it is empty: now the rest of the write list is asked.
      answers = true;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(askedFor(0).map((a) => a.url)).toContain('wss://a1/');
    } finally {
      vi.useRealTimers();
    }
  });

  it('is an outbox rule only — hybrid asks the configured list whatever was served where', async () => {
    const hybrid = build({ mode: 'hybrid' });
    hybrid.lists.set(ALICE, { read: [], write: ['wss://a1/'] });
    hybrid.store.ingest([noteBy(ALICE)], 'wss://served/');

    hybrid.scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await hybrid.scheduler.flush();
    await hybrid.scheduler.flush();

    expect(askedFor(0).map((a) => a.url)).toEqual(['wss://discovery/']);
  });
});

describe('results', () => {
  it('ingests into the store under the relay that served them', async () => {
    const { scheduler, store } = build();
    queryRelay.mockResolvedValue([profileEvent(ALICE, 'alice')]);

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    expect(store.getReplaceable(0, ALICE)?.content).toContain('alice');
    expect(store.get(wantEntity({ type: 'profile', pubkey: ALICE })!).foundOn).toEqual(['wss://mine/']);
  });

  it('settles the entity so a miss stops looking pending', async () => {
    const { scheduler, store } = build();
    const key = wantEntity({ type: 'profile', pubkey: ALICE })!;

    expect(store.get(key).settledAt).toBeUndefined();
    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    expect(store.get(key).event).toBeUndefined();
    expect(store.get(key).settledAt).toBeGreaterThan(0);
  });

  it('has the event in the store before the entity is settled', async () => {
    const { scheduler, store } = build();
    queryRelay.mockResolvedValue([profileEvent(ALICE, 'alice')]);
    const key = wantEntity({ type: 'profile', pubkey: ALICE })!;

    const seen: { event: boolean; settled: boolean }[] = [];
    store.subscribe(key, () => {
      const state = store.get(key);
      seen.push({ event: !!state.event, settled: state.settledAt !== undefined });
    });

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    // Never "settled with nothing" while the answer was already in hand.
    expect(seen.some((s) => s.settled && !s.event)).toBe(false);
  });

  it('routes by a relay list it ingested moments earlier', async () => {
    const { scheduler, store } = build();
    const lists = new Map<string, NostrEvent>([[ALICE, relayListEvent(ALICE, ['wss://alice/'])]]);
    queryRelay.mockImplementation(async (_url, filters) =>
      filters[0].kinds?.includes(10002) ? [lists.get(ALICE)!] : []);

    scheduler.want({ type: 'relayList', pubkey: ALICE }, 'interactive');
    await scheduler.flush();
    expect(store.getReplaceable(10002, ALICE)).toBeDefined();
  });

  it('reset makes a satisfied want fetchable again', async () => {
    const { scheduler } = build();

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();
    scheduler.reset();
    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    expect(askedFor(0)).toHaveLength(2);
  });
});

describe('event wants', () => {
  it('asks by id on the hint and our relays, not as a firehose', async () => {
    const { scheduler } = build();
    const id = '1'.repeat(64);

    scheduler.want({ type: 'event', id, hints: ['wss://hint/'] }, 'interactive');
    await scheduler.flush();

    const calls = queryRelay.mock.calls.filter(([, filters]) => filters[0].ids);
    // hint + ours + discovery: a bare id without hints can only be found
    // by asking broadly once the targeted tiers miss.
    expect(calls.map(([url]) => url).sort()).toEqual(['wss://discovery/', 'wss://hint/', 'wss://mine/']);
    expect(calls.every(([, filters]) => filters[0].ids?.[0] === id)).toBe(true);
  });
  it('a hit on the hint tier stops the walk — discovery is never asked', async () => {
    const { scheduler } = build();
    const id = '5'.repeat(64);
    const hit: NostrEvent = {
      id,
      pubkey: 'b'.repeat(64),
      kind: 1,
      tags: [],
      content: 'found on the hint relay',
      created_at: 1,
      sig: 's',
    };
    queryRelay.mockImplementation(async (url) => (url === 'wss://hint/' ? [hit] : []));

    scheduler.want({ type: 'event', id, hints: ['wss://hint/'] }, 'interactive');
    await scheduler.flush();

    const urls = queryRelay.mock.calls.map(([url]) => url);
    expect(urls).toEqual(['wss://hint/']);
  });
  it('re-asks a missed event when its hints grow — provenance arriving late is not a verdict', async () => {
    const { scheduler, store } = build();
    const id = '6'.repeat(64);
    const parent: NostrEvent = {
      id,
      pubkey: 'b'.repeat(64),
      kind: 1,
      tags: [],
      content: 'found once provenance lands',
      created_at: 1,
      sig: 's',
    };

    // first ask: no hints known, every relay misses it
    scheduler.want({ type: 'event', id }, 'interactive');
    await scheduler.flush();
    expect(store.getEvent(id)).toBeUndefined();
    expect(store.get(wantEntity({ type: 'event', id })!).settledAt).toBeDefined();

    // the note this one derives from turns up on a relay: the same want,
    // re-declared with that hint, re-asks immediately — the freshness
    // window must not hold the earlier miss.
    queryRelay.mockImplementation(async (url) => (url === 'wss://late-hint/' ? [parent] : []));
    scheduler.want({ type: 'event', id, hints: ['wss://late-hint/'] }, 'interactive');
    await scheduler.flush();
    expect(store.getEvent(id)).toEqual(parent);
  });
  it('a settled miss holds across re-wants — the parent loader is not re-opened on every render', async () => {
    const { scheduler, store } = build();
    const id = '2'.repeat(64);
    const key = wantEntity({ type: 'event', id })!;

    scheduler.want({ type: 'event', id }, 'interactive');
    await scheduler.flush();
    expect(store.get(key).settledAt).toBeDefined();

    // a remount asks again; within the miss window nothing re-runs and
    // the settled verdict stays — no second "fetching parent" round.
    queryRelay.mockClear();
    scheduler.want({ type: 'event', id }, 'interactive');
    await scheduler.flush();
    expect(queryRelay).not.toHaveBeenCalled();
    expect(store.get(key).settledAt).toBeDefined();
  });
  it('a miss re-asks once the window has passed, and a hit stays fresh forever', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, store } = build();
      const missed = '3'.repeat(64);
      const found: NostrEvent = {
        id: '4'.repeat(64),
        pubkey: 'b'.repeat(64),
        kind: 1,
        tags: [],
        content: 'hit',
        created_at: 1,
        sig: 's',
      };
      queryRelay.mockImplementation(async (_url, filters) =>
        filters[0].ids?.includes(found.id) ? [found] : []);

      scheduler.want({ type: 'event', id: missed }, 'interactive');
      scheduler.want({ type: 'event', id: found.id }, 'interactive');
      await vi.advanceTimersByTimeAsync(80);
      await scheduler.flush();
      expect(store.getEvent(found.id)).toEqual(found);

      // past the miss window: the miss is asked again, the hit never is.
      vi.setSystemTime(Date.now() + 6 * 60_000);
      queryRelay.mockClear();
      scheduler.want({ type: 'event', id: missed }, 'interactive');
      scheduler.want({ type: 'event', id: found.id }, 'interactive');
      await vi.advanceTimersByTimeAsync(80);
      await scheduler.flush();

      const askedIds = queryRelay.mock.calls
        .filter(([, filters]) => filters[0].ids)
        .flatMap(([, filters]) => filters[0].ids ?? []);
      expect(askedIds).toContain(missed);
      expect(askedIds).not.toContain(found.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an addressable longform in the store opens by id without any relay round-trip', async () => {
    const { store } = build();
    const id = 'a'.repeat(64);
    const longform: NostrEvent = {
      id,
      pubkey: 'b'.repeat(64),
      kind: 30023,
      tags: [['d', 'a-longform'], ['title', 'the headline']],
      content: 'body',
      created_at: 1,
      sig: 's',
    };

    store.ingest([longform], 'wss://feed-relay/');
    // the feed put it in the store; opening by id must find it there —
    // keyed addressable, aliased at event:id — with no relay round-trip.
    expect(store.getEvent(id)).toEqual(longform);
    expect(store.get(`event:${id}`).foundOn).toEqual(['wss://feed-relay/']);
  });
});

describe('engagement wants', () => {
  it('gives every relay in the union the full target set', async () => {
    const { scheduler, store } = build();
    const a = '1'.repeat(64);
    const b = '2'.repeat(64);

    store.ingest([
      { id: a, pubkey: ALICE, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128) },
    ], 'wss://one/');
    store.ingest([
      { id: b, pubkey: BOB, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128) },
    ], 'wss://two/');

    scheduler.want({ type: 'engagement', target: a }, 'prefetch');
    scheduler.want({ type: 'engagement', target: b }, 'prefetch');
    await scheduler.flush();

    const byUrl = Object.fromEntries(
      queryRelay.mock.calls
        .filter(([, filters]) => filters[0]['#e'])
        .map(([url, filters]) => [url, [...(filters[0]['#e'] ?? [])].sort()]),
    );

    // Full overlap: a slow relay can no longer orphan one target's counts,
    // because every relay in the union was asked about every target.
    expect(byUrl['wss://one/']).toEqual([a, b]);
    expect(byUrl['wss://two/']).toEqual([a, b]);
    expect(byUrl['wss://mine/']).toBeUndefined();
  });

  it('falls back to our relays when a note has no provenance yet', async () => {
    const { scheduler, store } = build();
    const a = '1'.repeat(64);
    store.ingest([
      { id: a, pubkey: ALICE, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128) },
    ], 'wss://one/');
    // Drop provenance the way a restore without foundOn would look.
    store.clear();
    store.restore([{
      event: { id: a, pubkey: ALICE, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128) },
      foundOn: [],
    }]);

    scheduler.want({ type: 'engagement', target: a }, 'interactive');
    await scheduler.flush();

    const urls = queryRelay.mock.calls
      .filter(([, filters]) => filters[0]['#e']?.[0] === a)
      .map(([url]) => url);
    expect(urls).toContain('wss://mine/');
  });

  it('a throwing query is surfaced, settles anyway, and never wedges the scheduler', async () => {
    const { scheduler, store } = build();
    const a = '1'.repeat(64);
    store.ingest([
      { id: a, pubkey: ALICE, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128) },
    ], 'wss://one/');

    // The relay explodes instead of answering — surfaced, not silent.
    const surfaced = vi.spyOn(console, 'error').mockImplementation(() => {});
    queryRelay.mockRejectedValueOnce(new Error('relay exploded'));
    scheduler.want({ type: 'engagement', target: a }, 'interactive');
    await scheduler.flush();

    // Settled regardless: the spinner resolves with whatever arrived.
    const key = wantEntity({ type: 'engagement', target: a })!;
    expect(store.get(key).settledAt).toBeDefined();
    // And the failure was surfaced, not swallowed.
    expect(surfaced.mock.calls.some(([, e]) => (e as Error).message === 'relay exploded')).toBe(true);
    surfaced.mockRestore();

    // And the scheduler is not wedged: a later want still runs.
    queryRelay.mockResolvedValueOnce([]);
    scheduler.want({ type: 'engagement', target: '2'.repeat(64) }, 'interactive');
    await scheduler.flush();
    const later = queryRelay.mock.calls.filter(([, filters]) => filters[0]['#e']?.[0] === '2'.repeat(64));
    expect(later.length).toBeGreaterThan(0);
  });

  it('re-asks in the background when a relay misses the lane deadline', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, store } = build();
      const a = '1'.repeat(64);
      store.ingest([
        { id: a, pubkey: ALICE, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128) },
      ], 'wss://one/');

      // First ask: the relay hangs past the lane deadline — silence must
      // not become a five-minute verdict.
      queryRelay.mockImplementationOnce(() => new Promise(() => {}));
      scheduler.want({ type: 'engagement', target: a }, 'interactive');
      const first = scheduler.flush();
      await vi.advanceTimersByTimeAsync(16_000);
      await first;
      expect(queryRelay).toHaveBeenCalledTimes(1);

      // The bounded retry fires ~2s later; the relay answers this time.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(queryRelay).toHaveBeenCalledTimes(2);

      // A fully-answered run resets the retry count — nothing further.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(queryRelay).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after two background retries', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, store } = build();
      const a = '1'.repeat(64);
      store.ingest([
        { id: a, pubkey: ALICE, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128) },
      ], 'wss://one/');

      // Every ask hangs: one initial + two retries, then a verdict.
      queryRelay.mockImplementation(() => new Promise(() => {}));
      scheduler.want({ type: 'engagement', target: a }, 'interactive');
      const run = scheduler.flush();
      await vi.advanceTimersByTimeAsync(16_000);
      await run;

      await vi.advanceTimersByTimeAsync(18_000); // retry 1 runs, hangs, deadline
      await vi.advanceTimersByTimeAsync(18_000); // retry 2 runs, hangs, deadline
      expect(queryRelay).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(60_000); // no third retry
      expect(queryRelay).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a relay unanswered when one of its slices hangs past the deadline', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, store } = build();
      // 51 targets on one relay → two slices at the 50-id chunk. One
      // slice answers, the sibling hangs: the relay must still count as
      // unanswered, or the hung slice's subjects settle a verdict on
      // silence.
      const targets = Array.from({ length: 51 }, (_, i) => String(i + 1).padStart(64, '0'));
      store.ingest(targets.map((id) => ({
        id, pubkey: ALICE, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128),
      })), 'wss://one/');

      let asks = 0;
      queryRelay.mockImplementation(() => {
        asks += 1;
        return asks === 1 ? Promise.resolve([]) : new Promise(() => {});
      });
      for (const target of targets) scheduler.want({ type: 'engagement', target }, 'interactive');
      const run = scheduler.flush();
      await vi.advanceTimersByTimeAsync(16_000);
      await run;
      expect(queryRelay).toHaveBeenCalledTimes(2);

      // The hung slice re-asks in the background instead of a verdict.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(queryRelay.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('thread wants', () => {
  it('asks found-on relays and the root author inbox, not a firehose', async () => {
    const { scheduler, store, lists } = build();
    const parent = '1'.repeat(64);
    lists.set(ALICE, { read: ['wss://alice-in/'], write: ['wss://alice-out/'] });
    store.ingest([
      { id: parent, pubkey: ALICE, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128) },
    ], 'wss://found/');

    scheduler.want({ type: 'thread', parent, author: ALICE }, 'interactive');
    await scheduler.flush();

    const threadCalls = queryRelay.mock.calls.filter(([, filters]) =>
      filters[0].kinds?.includes(1111) && filters[0]['#e']);
    expect(threadCalls.map(([url]) => url).sort()).toEqual(['wss://alice-in/', 'wss://found/']);
    expect(threadCalls.every(([, filters]) => filters[0]['#e']?.[0] === parent)).toBe(true);
    expect(threadCalls.some(([url]) => url === 'wss://alice-out/' || url === 'wss://mine/')).toBe(false);
  });
});

describe('authorNotes wants', () => {
  it('asks the author outbox for their notes', async () => {
    const { scheduler, lists } = build();
    lists.set(ALICE, { read: [], write: ['wss://alice/'] });

    scheduler.want({ type: 'authorNotes', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    const calls = queryRelay.mock.calls.filter(([, filters]) => filters[0].kinds?.includes(1));
    expect(calls.map(([url]) => url)).toEqual(['wss://alice/', 'wss://mine/']);
    expect(calls[0][1][0].authors).toEqual([ALICE]);
  });

  it('asks the logged-in user’s write relays for their own notes', async () => {
    const { scheduler } = build();

    scheduler.want({ type: 'authorNotes', pubkey: ME }, 'interactive');
    await scheduler.flush();

    const calls = queryRelay.mock.calls.filter(([, filters]) => filters[0].kinds?.includes(1));
    expect(calls.map(([url]) => url)).toEqual(['wss://mine/']);
    expect(calls[0][1][0].authors).toEqual([ME]);
  });
});

describe('followers wants', () => {
  it('asks kind 3 tagged with this pubkey, not the author outbox only', async () => {
    const { scheduler, lists } = build();
    lists.set(ALICE, { read: [], write: ['wss://alice/'] });

    scheduler.want({ type: 'followers', pubkey: ALICE }, 'interactive');
    await scheduler.flush();

    const calls = queryRelay.mock.calls.filter(([, filters]) => filters[0].kinds?.includes(3));
    expect(calls.map(([url]) => url).sort()).toEqual(['wss://alice/', 'wss://mine/']);
    expect(calls.every(([, filters]) => filters[0]['#p']?.[0] === ALICE)).toBe(true);
  });
});

describe('private feed wants', () => {
  const GRAPH = 'aa'.repeat(32);
  const ALIAS = 'ff'.repeat(32);
  const D = 'dd'.repeat(32);
  const NOTE = 'nn'.repeat(32);

  it('asks my read relays for connections by graph id, not an outbox', async () => {
    const { scheduler, lists } = build();
    lists.set(ALICE, { read: [], write: ['wss://alice/'] });

    scheduler.want({ type: 'connections', derivedIdentityId: GRAPH }, 'interactive');
    await scheduler.flush();

    expect(queryRelay.mock.calls.map(([url]) => url)).toEqual(['wss://mine/']);
    expect(queryRelay.mock.calls[0][1][0]).toMatchObject({
      kinds: [30378],
      '#c': [GRAPH],
    });
  });

  it('looks up a connection offer by d tag on my read relays', async () => {
    const { scheduler } = build();
    scheduler.want({ type: 'connectionOffer', d: D, offerer: ALICE }, 'interactive');
    await scheduler.flush();

    expect(queryRelay.mock.calls[0][1][0]).toMatchObject({
      kinds: [30378],
      '#d': [D],
    });
    expect(queryRelay.mock.calls.map(([url]) => url)).toEqual(['wss://mine/']);
  });

  it('asks my read relays for private events by alias', async () => {
    const { scheduler } = build();
    scheduler.want({ type: 'privateNotes', aliases: [ALIAS], peers: [] }, 'interactive');
    await scheduler.flush();

    expect(queryRelay.mock.calls[0][1][0]).toMatchObject({
      kinds: [1370, 1470],
      '#f': [ALIAS],
    });
    expect(queryRelay.mock.calls.map(([url]) => url)).toEqual(['wss://mine/']);
  });

  it('does not send a private-note filter with no aliases', async () => {
    const { scheduler } = build();
    scheduler.want({ type: 'privateNotes', aliases: [], peers: [] }, 'interactive');
    await scheduler.flush();
    expect(queryRelay).not.toHaveBeenCalled();
  });

  it('asks for conversation events by note id', async () => {
    const { scheduler } = build();
    scheduler.want({ type: 'privateReplies', noteIds: [NOTE], peers: [] }, 'interactive');
    await scheduler.flush();

    expect(queryRelay.mock.calls[0][1][0]).toMatchObject({
      kinds: [1470],
      '#n': [NOTE],
    });
  });

  it('holds a private want until our relays are known — nothing runs on the fallback', async () => {
    const { scheduler, store, ctx } = build({ myRelays: [] });
    const entity = wantEntity({ type: 'privateNotes', aliases: [ALIAS], peers: [] })!;

    scheduler.want({ type: 'privateNotes', aliases: [ALIAS], peers: [] }, 'interactive');
    await scheduler.flush();

    // Not run at all — no discovery-relay query, no settle — just held.
    expect(queryRelay).not.toHaveBeenCalled();
    expect(store.get(entity).settledAt).toBeUndefined();

    // Our relay list lands; reroute runs it where it belongs.
    ctx.myRelays = [{ url: 'wss://mine/', read: true, write: true }];
    scheduler.reroute();
    await scheduler.flush();

    expect(queryRelay.mock.calls.map(([url]) => url)).toEqual(['wss://mine/']);
    expect(store.get(entity).settledAt).toBeDefined();
  });

  it('holds the own follow list until our relays are known, then asks there', async () => {
    const { scheduler, store, ctx } = build({ pubkey: ME, myRelays: [] });
    const entity = wantEntity({ type: 'followList', pubkey: ME })!;

    scheduler.want({ type: 'followList', pubkey: ME }, 'interactive');
    await scheduler.flush();

    // Not settled on the discovery fallback — a miss there must not lock
    // in as a verdict for the staleness window.
    expect(store.get(entity).settledAt).toBeUndefined();

    ctx.myRelays = [{ url: 'wss://mine/', read: true, write: true }];
    scheduler.reroute();
    await scheduler.flush();

    const kind3 = queryRelay.mock.calls.filter(([, f]) => f[0].kinds?.includes(3));
    expect(kind3.some(([url]) => url === 'wss://mine/')).toBe(true);
    expect(store.get(entity).settledAt).toBeDefined();
  });

  it('runs a held want once the own relay list settles as not existing', async () => {
    const { scheduler, store } = build({ myRelays: [] });
    const entity = wantEntity({ type: 'privateNotes', aliases: [ALIAS], peers: [] })!;

    scheduler.want({ type: 'privateNotes', aliases: [ALIAS], peers: [] }, 'interactive');
    // The user's own relay-list want resolves empty in the same breath.
    scheduler.want({ type: 'relayList', pubkey: ME }, 'interactive');
    await scheduler.flush();
    await scheduler.flush();

    // No list exists: the discovery relays are all the routing there is —
    // both the relay-list lookup and the (previously held) private want.
    expect(queryRelay.mock.calls.map(([url]) => url).every((url) => url === 'wss://discovery/')).toBe(true);
    expect(store.get(entity).settledAt).toBeDefined();
  });
  it('fans private notes out to connected peers write relays', async () => {
    const { scheduler, lists } = build();
    lists.set(ALICE, { read: [], write: ['wss://alice/'] });

    scheduler.want({ type: 'privateNotes', aliases: [ALIAS], peers: [ALICE, BOB] }, 'interactive');
    await scheduler.flush();
    await scheduler.flush();

    const calls = queryRelay.mock.calls.filter(([, filters]) => filters[0].kinds?.includes(1370));
    expect(calls.map(([url]) => url).sort()).toEqual(['wss://alice/', 'wss://mine/']);
    // BOB has no relay list yet: asked for on ours, plus a background lookup.
    const lookups = queryRelay.mock.calls.filter(([, filters]) => filters[0].kinds?.includes(10002));
    expect(lookups.some(([, filters]) => filters[0].authors?.includes(BOB))).toBe(true);
  });
});

describe('debounce', () => {
  it('batches wants that arrive within the window into one request', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler } = build();

      scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
      await vi.advanceTimersByTimeAsync(40);
      scheduler.want({ type: 'profile', pubkey: BOB }, 'interactive');
      await vi.advanceTimersByTimeAsync(100);

      expect(askedFor(0)).toEqual([
        { url: 'wss://mine/', kinds: [0], authors: [ALICE, BOB].sort() },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('engagement spinner end-to-end', () => {
  it('resolves the spinner even when a relay never answers', { timeout: 25_000 }, async () => {
    const { scheduler, store } = build();
    const a = '1'.repeat(64);
    store.ingest([
      { id: a, pubkey: ALICE, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128) },
    ], 'wss://one/');

    // A relay that NEVER answers — not rejects, hangs.
    queryRelay.mockImplementationOnce(() => new Promise(() => {}));
    scheduler.want({ type: 'engagement', target: a }, 'interactive');
    await scheduler.flush();

    const key = wantEntity({ type: 'engagement', target: a })!;
    expect(store.get(key).settledAt).toBeDefined();
  });
});

describe('network mode: hybrid', () => {
  it('asks the configured list for a stranger’s profile and never queues their relay list', async () => {
    const { scheduler } = build({ mode: 'hybrid' });

    scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
    await scheduler.flush();
    expect(askedFor(0)).toEqual([{ url: 'wss://discovery/', kinds: [0], authors: [ALICE] }]);

    // Nothing was queued behind it: a second flush sends nothing.
    queryRelay.mockClear();
    await scheduler.flush();
    expect(asked()).toEqual([]);
  });

  it('keeps our own profile on our write relays as well as the list', async () => {
    const { scheduler } = build({ mode: 'hybrid' });

    scheduler.want({ type: 'profile', pubkey: ME }, 'interactive');
    await scheduler.flush();

    expect(askedFor(0).map((a) => a.url).sort()).toEqual(['wss://discovery/', 'wss://mine/']);
  });

  it('resolves an event by id on the list without queuing the author’s relay list', async () => {
    const { scheduler } = build({ mode: 'hybrid' });

    scheduler.want({ type: 'event', id: '1'.repeat(64), author: ALICE }, 'interactive');
    await scheduler.flush();
    expect(asked().map((a) => a.url)).toEqual(['wss://discovery/']);

    queryRelay.mockClear();
    await scheduler.flush();
    expect(asked()).toEqual([]);
  });
});

describe('network mode: relays', () => {
  it('runs a private want on the configured list at once — nothing waits for a NIP-65 list that never routes', async () => {
    const { scheduler, store } = build({ mode: 'relays', myRelays: [] });
    const entity = wantEntity({ type: 'privateNotes', aliases: ['ff'.repeat(32)], peers: [] })!;

    scheduler.want({ type: 'privateNotes', aliases: ['ff'.repeat(32)], peers: [] }, 'interactive');
    await scheduler.flush();

    expect(queryRelay.mock.calls.map(([url]) => url)).toEqual(['wss://discovery/']);
    expect(store.get(entity).settledAt).toBeDefined();
  });
});

describe('concurrent batches', () => {
  const hangCounts = () => {
    queryRelay.mockImplementation((_url, filters) =>
      filters[0].kinds?.includes(7) ? new Promise(() => {}) : Promise.resolve([]));
  };

  it('dispatches a want declared during a hung batch without waiting for it', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, store } = build();
      const a = '1'.repeat(64);
      store.ingest([
        { id: a, pubkey: ALICE, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128) },
      ], 'wss://one/');
      // The counts relay hangs past the lane deadline; everything else answers.
      hangCounts();

      scheduler.want({ type: 'engagement', target: a }, 'background');
      const first = scheduler.flush();
      await vi.advanceTimersByTimeAsync(0);
      expect(askedFor(0)).toEqual([]);

      scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
      void scheduler.flush();
      await vi.advanceTimersByTimeAsync(0);

      // Sent while the first batch is still hung — not queued behind it.
      // (ALICE's note came from one relay, so that is where her profile is asked.)
      expect(askedFor(0).map((x) => x.url)).toEqual(['wss://one/']);

      await vi.advanceTimersByTimeAsync(16_000);
      await first;
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles each runner’s wants as it finishes — a hung sibling on the same lane holds nobody', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, store } = build();
      const a = '1'.repeat(64);
      store.ingest([
        { id: a, pubkey: ALICE, created_at: 1, kind: 1, tags: [], content: '', sig: 'c'.repeat(128) },
      ], 'wss://one/');
      hangCounts();

      scheduler.want({ type: 'engagement', target: a }, 'interactive');
      scheduler.want({ type: 'profile', pubkey: ALICE }, 'interactive');
      const run = scheduler.flush();
      await vi.advanceTimersByTimeAsync(100);

      const profile = wantEntity({ type: 'profile', pubkey: ALICE })!;
      const counts = wantEntity({ type: 'engagement', target: a })!;
      expect(store.get(profile).settledAt).toBeDefined();
      expect(store.get(counts).settledAt).toBeUndefined();

      await vi.advanceTimersByTimeAsync(16_000);
      await run;
      expect(store.get(counts).settledAt).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

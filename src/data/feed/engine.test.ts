import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent, NostrFilter } from '@nostrify/nostrify';
import type { RelayResult } from '@/net/net';
import type { RoutingContext } from '@/data/routing';
import { MAX_FILTER_AUTHORS } from '@/data/routing';
import { createStore } from '@/data/store';
import { createSlotLimiter, type SlotLimiter } from '@/data/slots';
import { createFeedEngine, PAGE_LIMIT, PROBE_LIMIT, REASKS, RECONCILE_MS, WAVE, type EngineDeps, type FeedEngine } from './engine';
import type { FeedSpec } from './spec';

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);

let seq = 0;
const note = (
  created_at: number,
  pubkey = ALICE,
  id = `${(seq += 1)}`.padStart(64, '0'),
): NostrEvent => ({
  id,
  pubkey,
  created_at,
  kind: 1,
  tags: [],
  content: '',
  sig: 'c'.repeat(128),
});

/** A fake relay: answers a window from a fixed corpus, like a real one. */
interface FakeRelay {
  events: NostrEvent[];
  eose?: boolean;
}

const build = (
  relays: Record<string, FakeRelay>,
  over: Partial<FeedSpec> = {},
  deps: { pageWaitMs?: number; query?: EngineDeps['query']; limiter?: SlotLimiter } = {},
) => {
  const store = createStore();

  const ctx: RoutingContext = {
    mode: 'outbox',
    pubkey: 'e'.repeat(64),
    myRelays: [{ url: 'wss://mine/', read: true, write: true }],
    discovery: [],
    authorRelays: {
      get: (pubkey) =>
        pubkey === ALICE || pubkey === BOB
          ? { read: [], write: Object.keys(relays) }
          : undefined,
    },
  };

  const fake = vi.fn(async (url: string, filters: NostrFilter[]): Promise<RelayResult> => {
    const relay = relays[url];
    const { until, since, limit = 100 } = filters[0];

    const matching = relay.events
      .filter((e) => (until === undefined || e.created_at <= until))
      .filter((e) => (since === undefined || e.created_at >= since))
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, limit);

    return { url, events: matching, eose: relay.eose ?? true };
  });

  const spec: FeedSpec = {
    id: 'test',
    kinds: () => [1],
    authors: () => [ALICE, BOB],
    routing: 'outbox',
    ...over,
  };

  const engine = createFeedEngine(spec, {
    target: store,
    context: () => ctx,
    limiter: deps.limiter ?? createSlotLimiter(),
    query: deps.query ?? fake,
    pageWaitMs: deps.pageWaitMs,
  });

  return { engine, store, query: fake, ctx };
};

const rendered = (engine: FeedEngine) =>
  engine.getState().pages.flatMap((p) => p.events).map((e) => e.created_at);

beforeEach(() => {
  seq = 0;
});

describe('sealed pages', () => {
  it('renders the first page newest-first', async () => {
    const { engine } = build({
      'wss://a/': { events: [note(500), note(300), note(100)] },
    });

    await engine.loadMore();
    expect(rendered(engine)).toEqual([500, 300, 100]);
  });

  it('never reorders or duplicates across pages', async () => {
    // Enough events that no relay can answer the whole feed at once.
    const events = Array.from({ length: 250 }, (_, i) => note(1000 - i));
    const { engine } = build({ 'wss://a/': { events } });

    await engine.loadMore();
    const firstPage = [...rendered(engine)];
    await engine.loadMore();
    await engine.loadMore();

    const all = rendered(engine);
    // The first page is still exactly where and what it was.
    expect(all.slice(0, firstPage.length)).toEqual(firstPage);
    // Strictly descending overall: nothing was inserted out of order.
    expect([...all].sort((x, y) => y - x)).toEqual(all);
    expect(new Set(all).size).toBe(all.length);
  });

  it('holds back events a relay gave us but could not prove complete', async () => {
    const { engine } = build({
      // Deep but capped at the limit; only complete down to its oldest.
      'wss://deep/': { events: Array.from({ length: 100 }, (_, i) => note(1000 - i)) },
      // Exhausted, and its events sit below where deep stops.
      'wss://old/': { events: [note(500), note(400)] },
    });

    await engine.loadMore();

    // deep proves coverage only down to 901, so old's 500 and 400 are in
    // hand but cannot be shown yet — they sit in a range no relay has
    // confirmed is complete.
    expect(rendered(engine)).not.toContain(500);
    expect(Math.min(...rendered(engine))).toBeGreaterThanOrEqual(901);

    // Paging down eventually reaches them.
    for (let i = 0; i < 5 && !rendered(engine).includes(500); i += 1) {
      await engine.loadMore();
    }
    expect(rendered(engine)).toContain(500);
  });

  it('loses nothing when a page is clipped short of the watermark', async () => {
    // One relay, 100 events: the watermark covers all of them but a page
    // only holds PAGE_LIMIT, so the rest must arrive on the next page.
    const events = Array.from({ length: 100 }, (_, i) => note(1000 - i));
    const { engine } = build({ 'wss://a/': { events } });

    await engine.loadMore();
    await engine.loadMore();

    const shown = rendered(engine);
    expect(shown).toHaveLength(100);
    expect(shown[0]).toBe(1000);
    expect(shown.at(-1)).toBe(901);
    expect(new Set(shown).size).toBe(100);
  });

  it('caps a page at the page limit', async () => {
    const events = Array.from({ length: 100 }, (_, i) => note(1000 - i));
    const { engine } = build({ 'wss://a/': { events } });

    await engine.loadMore();
    expect(engine.getState().pages[0].events).toHaveLength(PAGE_LIMIT);
  });

  it('stops when every relay is exhausted', async () => {
    const { engine } = build({ 'wss://a/': { events: [note(500), note(400)] } });

    await engine.loadMore();
    expect(engine.getState().exhausted).toBe(true);

    const before = rendered(engine);
    await engine.loadMore();
    expect(rendered(engine)).toEqual(before);
  });

  it('does not advance the cursor when no relay answered', async () => {
    const { engine } = build({ 'wss://dead/': { events: [], eose: false } });

    const cursorBefore = engine.getState().cursor;
    await engine.loadMore();

    expect(engine.getState().cursor).toBe(cursorBefore);
    expect(engine.getState().degraded).toEqual(['wss://dead/']);
    expect(engine.getState().exhausted).toBe(false);
  });

  it('counts an attempt even when there was nowhere to ask', async () => {
    // Nobody's relay list is known, so outbox routing yields no relays.
    const { engine, ctx, query } = build({ 'wss://a/': { events: [note(500)] } });
    ctx.authorRelays = { get: () => undefined };

    await engine.loadMore();
    await engine.loadMore();

    expect(query).not.toHaveBeenCalled();
    // Untried and tried-empty must be distinguishable, or a caller that
    // retries on "no pages" will spin.
    expect(engine.getState().attempts).toBe(2);
    expect(engine.getState().exhausted).toBe(false);
  });

  it('counts attempts so a caller can tell untried from tried-empty', async () => {
    const { engine } = build({ 'wss://a/': { events: [note(500)] } });

    expect(engine.getState().attempts).toBe(0);
    await engine.loadMore();
    expect(engine.getState().attempts).toBe(1);

    // Exhausted, so this one short-circuits and is not an attempt.
    await engine.loadMore();
    expect(engine.getState().attempts).toBe(1);
  });

  it('dedupes an event served by two relays', async () => {
    const shared = note(500, ALICE, 'f'.repeat(64));
    const { engine } = build({
      'wss://a/': { events: [shared, note(400)] },
      'wss://b/': { events: [shared, note(300)] },
    });

    await engine.loadMore();
    const ids = engine.getState().pages[0].events.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('ignores events from authors the spec did not ask for', async () => {
    const stranger = 'd'.repeat(64);
    const { engine } = build({
      'wss://a/': { events: [note(500), note(450, stranger), note(400, BOB)] },
    });

    await engine.loadMore();
    expect(rendered(engine)).toEqual([500, 400]);
  });

  it('puts everything it received into the store, including held-back events', async () => {
    const { engine, store } = build({
      'wss://deep/': { events: Array.from({ length: 100 }, (_, i) => note(1000 - i)) },
      'wss://old/': { events: [note(500)] },
    });

    await engine.loadMore();

    // Below the floor, so not rendered — but held, and stamped with the
    // relay that served it, which is what engagement routing needs.
    const held = store.queryByAuthors([ALICE], [1], { until: 500, since: 500 })[0];
    expect(held).toBeDefined();
    expect(store.get(`event:${held.id}`).foundOn).toEqual(['wss://old/']);
  });

  it('does not fetch at all when the spec has no authors', async () => {
    const { engine, query } = build({ 'wss://a/': { events: [note(500)] } }, {
      authors: () => [],
    });

    await engine.loadMore();
    expect(query).not.toHaveBeenCalled();
    expect(rendered(engine)).toEqual([]);
  });
  it('does not fetch at all when the spec has no kinds', async () => {
    const { engine, query } = build({ 'wss://a/': { events: [note(500)] } }, {
      kinds: () => [],
    });

    await engine.loadMore();
    expect(query).not.toHaveBeenCalled();
    expect(rendered(engine)).toEqual([]);
  });

  it('drops events of other kinds even when the relay serves them anyway', async () => {
    const repost = { ...note(500), kind: 6 };
    const { engine } = build({ 'wss://a/': { events: [repost] } });

    await engine.loadMore();
    expect(rendered(engine)).toEqual([]);
  });


  it('asks each relay only about the authors that declared it', async () => {
    const { engine, query } = build({ 'wss://a/': { events: [note(500)] } });

    await engine.loadMore();
    expect(query.mock.calls[0][1][0].authors).toEqual([ALICE, BOB]);
  });
});

describe('forward pagination', () => {
  it('buffers new notes instead of inserting them', async () => {
    const relay: FakeRelay = { events: [note(500), note(400)] };
    const { engine } = build({ 'wss://a/': relay });

    await engine.loadMore();
    const onScreen = [...rendered(engine)];

    relay.events = [note(900), note(800), ...relay.events];
    await engine.poll();

    // Nothing moved. The new notes wait to be asked for.
    expect(rendered(engine)).toEqual(onScreen);
    expect(engine.getState().pending.map((e) => e.created_at).sort((a, b) => b - a))
      .toEqual([900, 800]);
  });

  it('puts accepted notes at the top, newest-first', async () => {
    const relay: FakeRelay = { events: [note(500), note(400)] };
    const { engine } = build({ 'wss://a/': relay });

    await engine.loadMore();
    relay.events = [note(800), note(900), ...relay.events];
    await engine.poll();
    engine.acceptPending();

    expect(rendered(engine)).toEqual([900, 800, 500, 400]);
    expect(engine.getState().pending).toEqual([]);
    expect(engine.getState().ceiling).toBe(900);
  });

  it('never buffers something already on screen', async () => {
    const relay: FakeRelay = { events: [note(500), note(400)] };
    const { engine } = build({ 'wss://a/': relay });

    await engine.loadMore();
    await engine.poll();
    await engine.poll();

    expect(engine.getState().pending).toEqual([]);
  });

  it('does not buffer the same note twice across polls', async () => {
    const relay: FakeRelay = { events: [note(500)] };
    const { engine } = build({ 'wss://a/': relay });

    await engine.loadMore();
    relay.events = [note(900), ...relay.events];
    await engine.poll();
    await engine.poll();

    expect(engine.getState().pending).toHaveLength(1);
  });

  it('re-seals from the top rather than stitching a gap bigger than a page', async () => {
    const relay: FakeRelay = { events: [note(500), note(400)] };
    const { engine } = build({ 'wss://a/': relay });

    await engine.loadMore();

    // Away long enough that far more than a page accumulated.
    const flood = Array.from({ length: PAGE_LIMIT + 20 }, (_, i) => note(10_000 - i));
    relay.events = [...flood, ...relay.events];
    await engine.poll();

    // Not stitched onto a stale view: the feed starts again from the top.
    expect(engine.getState().pending).toEqual([]);
    expect(engine.getState().pages).toHaveLength(1);
    expect(rendered(engine)[0]).toBe(10_000);
  });

  it('does nothing before a first page exists', async () => {
    const { engine, query } = build({ 'wss://a/': { events: [note(500)] } });

    await engine.poll();
    expect(query).not.toHaveBeenCalled();
  });
});

describe('hydrateFromStore', () => {
  it('seals a first page from what the store already holds', () => {
    const { engine, store } = build({ 'wss://a/': { events: [] } });
    store.ingest([note(500), note(400), note(300, BOB)], 'wss://disk/');

    expect(engine.hydrateFromStore()).toBe(true);
    expect(rendered(engine)).toEqual([500, 400, 300]);
    expect(engine.getState().exhausted).toBe(false);
    expect(engine.getState().cursor).toBeGreaterThan(500);
    expect(engine.getState().ceiling).toBe(500);
  });

  it('does not claim a seed as completeness, so loadMore still walks down', async () => {
    const relay: FakeRelay = { events: [note(500), note(400), note(200), note(100)] };
    const { engine, store } = build({ 'wss://a/': relay });
    store.ingest([note(500), note(400)], 'wss://disk/');

    engine.hydrateFromStore();
    await engine.loadMore();

    expect(rendered(engine)).toEqual([500, 400, 200, 100]);
  });

  it('puts newer notes on screen after a disk seed — there is no reading position yet', async () => {
    const relay: FakeRelay = { events: [note(900), note(500)] };
    const { engine, store } = build({ 'wss://a/': relay });
    store.ingest([note(500)], 'wss://disk/');

    engine.hydrateFromStore();
    await engine.poll();

    expect(rendered(engine)).toEqual([900, 500]);
    expect(engine.getState().pending).toEqual([]);
  });

  it('replaces the whole provisional stack with the first page that answers — nothing newer lands below a seed', async () => {
    const { engine, store, query } = build({
      'wss://a/': { events: [note(900), note(500)] },
      'wss://b/': { events: [note(800)] },
    });
    store.ingest([note(500)], 'wss://disk/');
    engine.hydrateFromStore();
    // The poll reached one relay only, so its newer note stacks on the seed.
    const answer = query.getMockImplementation()!;
    query.mockImplementation(async (url, filters) =>
      filters[0].since !== undefined && url === 'wss://b/' ? { url, events: [], eose: true } : answer(url, filters));
    await engine.poll();
    expect(rendered(engine)).toEqual([900, 500]);

    // The next page answers from both: it replaces the stack, in order.
    query.mockImplementation(answer);
    await engine.loadMore();
    expect(rendered(engine)).toEqual([900, 800, 500]);
    expect(engine.getState().pages).toHaveLength(1);
  });

  it('does nothing when the store has no matching notes', () => {
    const { engine } = build({ 'wss://a/': { events: [] } });
    expect(engine.hydrateFromStore()).toBe(false);
    expect(engine.getState().pages).toEqual([]);
    expect(engine.getState().attempts).toBe(0);
  });

  it('does not reseal a feed that already has pages', async () => {
    const { engine, store } = build({
      'wss://a/': { events: [note(500)] },
    });

    await engine.loadMore();
    store.ingest([note(400)], 'wss://disk/');

    expect(engine.hydrateFromStore()).toBe(false);
    expect(rendered(engine)).toEqual([500]);
  });
});

describe('page wait', () => {
  it('clears loading after the wait even if leftover relays hang', async () => {
    vi.useFakeTimers();
    try {
      const { engine, query } = build(
        {
          'wss://a/': { events: [note(500)] },
          'wss://b/': { events: [note(400)] },
        },
        {},
        { pageWaitMs: 40 },
      );
      query.mockImplementation(async (url) => {
        if (url === 'wss://b/') return new Promise(() => {});
        return { url, events: [note(500)], eose: true };
      });

      const done = engine.loadMore();
      await vi.advanceTimersByTimeAsync(50);
      await done;

      expect(engine.getState().loading).toBe(false);
      expect(rendered(engine)).toEqual([500]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not wait forever when no relay answers', async () => {
    vi.useFakeTimers();
    try {
      const { engine, query } = build(
        { 'wss://a/': { events: [note(500)] } },
        {},
        { pageWaitMs: 40 },
      );
      query.mockImplementation(() => new Promise(() => {}));

      const done = engine.loadMore();
      await vi.advanceTimersByTimeAsync(90);
      await done;

      expect(engine.getState().loading).toBe(false);
      expect(engine.getState().attempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('seals with arrived relays instead of waiting on a hung one', async () => {
    vi.useFakeTimers();
    try {
      const { engine, query } = build(
        {
          'wss://a/': { events: [note(500)] },
          'wss://b/': { events: [note(400)] },
        },
        {},
        { pageWaitMs: 40 },
      );
      query.mockImplementation(async (url) => {
        if (url === 'wss://b/') return new Promise(() => {});
        return { url, events: [note(500)], eose: true };
      });

      const done = engine.loadMore();
      await vi.advanceTimersByTimeAsync(50);
      await done;

      expect(rendered(engine)).toEqual([500]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('buffers a first-wave straggler’s newer notes for the top instead of rewriting the page', async () => {
    vi.useFakeTimers();
    try {
      const { engine, query } = build(
        { 'wss://a/': { events: [] }, 'wss://b/': { events: [] } },
        {},
        { pageWaitMs: 40 },
      );
      query.mockImplementation(async (url) => {
        if (url === 'wss://b/') {
          await new Promise<void>((resolve) => setTimeout(resolve, 80));
          return { url, events: [note(900, BOB), note(800, BOB)], eose: true };
        }
        return { url, events: [note(100), note(50)], eose: true };
      });

      const done = engine.loadMore();
      await vi.advanceTimersByTimeAsync(50);
      await done;
      expect(rendered(engine)).toEqual([100, 50]);
      expect(engine.getState().exhausted).toBe(false);

      // The straggler is not lost with the deadline: its notes land where their time puts them.
      await vi.advanceTimersByTimeAsync(200);
      expect(rendered(engine)).toEqual([100, 50]);
      expect(engine.getState().pending.map((e) => e.created_at)).toEqual([900, 800]);

      engine.acceptPending();
      expect(rendered(engine)).toEqual([900, 800, 100, 50]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('slots a first-wave straggler’s notes into the page when their time is inside it', async () => {
    vi.useFakeTimers();
    try {
      const { engine, query } = build(
        { 'wss://a/': { events: [] }, 'wss://b/': { events: [] } },
        {},
        { pageWaitMs: 40 },
      );
      query.mockImplementation(async (url) => {
        if (url === 'wss://b/') {
          await new Promise<void>((resolve) => setTimeout(resolve, 80));
          return { url, events: [note(900, BOB), note(450, BOB)], eose: true };
        }
        return { url, events: [note(500), note(400)], eose: true };
      });

      const done = engine.loadMore();
      await vi.advanceTimersByTimeAsync(50);
      await done;
      expect(rendered(engine)).toEqual([500, 400]);

      await vi.advanceTimersByTimeAsync(200);
      // 450 belongs between its neighbours; 900 is newer than the top, so it waits behind the control.
      expect(rendered(engine)).toEqual([500, 450, 400]);
      expect(engine.getState().pending.map((e) => e.created_at)).toEqual([900]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('reset', () => {
  it('clears pages and lets the feed rebuild', async () => {
    const { engine } = build({ 'wss://a/': { events: [note(500), note(400)] } });

    await engine.loadMore();
    engine.reset();

    expect(engine.getState().pages).toEqual([]);
    expect(engine.getState().exhausted).toBe(false);
    expect(engine.getState().attempts).toBe(0);

    await engine.loadMore();
    expect(rendered(engine)).toEqual([500, 400]);
  });
});

describe('subscribers', () => {
  it('is notified when a page seals', async () => {
    const { engine } = build({ 'wss://a/': { events: [note(500)] } });
    const listener = vi.fn();

    engine.subscribe(listener);
    await engine.loadMore();

    expect(listener).toHaveBeenCalled();
    expect(engine.getState().pages).toHaveLength(1);
  });

  it('stops notifying after unsubscribe', async () => {
    const { engine } = build({ 'wss://a/': { events: [note(500)] } });
    const listener = vi.fn();

    engine.subscribe(listener)();
    await engine.loadMore();

    expect(listener).not.toHaveBeenCalled();
  });
});

describe('outbox waves', () => {
  /** `count` relays, each declared by both authors, each serving `per`
   * notes at timestamps of its own so pages never overlap across relays. */
  const crowd = (count: number, per: number): Record<string, FakeRelay> =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `wss://r${String(i).padStart(2, '0')}/`,
        { events: Array.from({ length: per }, (_, j) => note(100_000 - i * 100 - j, i % 2 ? ALICE : BOB)) },
      ]),
    );

  const askedUrls = (query: { mock: { calls: [string, NostrFilter[]][] } }): string[] =>
    [...new Set(query.mock.calls.map(([url]) => url))];

  /** Lets every queued job send — background asks start in microtasks. */
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it('shows the page on the first wave alone, and still asks everyone else', async () => {
    const { engine, query } = build(crowd(30, 5));

    await engine.loadMore();
    await settle();

    expect(rendered(engine)).toHaveLength(PAGE_LIMIT);
    // Nobody's relays are skipped for being past the first wave.
    expect(askedUrls(query)).toHaveLength(30);
  });

  it('fills a short page in from everyone, by time', async () => {
    vi.useFakeTimers();
    try {
      const { engine, query } = build(crowd(30, 1));

      await engine.loadMore();
      // The first wave's twelve made the page; the rest arrive in the background.
      expect(rendered(engine)).toHaveLength(WAVE);

      await vi.advanceTimersByTimeAsync(RECONCILE_MS + 1);
      expect(askedUrls(query)).toHaveLength(30);
      const times = rendered(engine);
      expect(times).toHaveLength(30);
      expect(times).toEqual([...times].sort((a, b) => b - a));
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks relays that have served this feed ahead of ones that merely cover more authors', async () => {
    const { engine, store, query, ctx } = build({
      'wss://big/': { events: Array.from({ length: 20 }, (_, i) => note(900 - i)) },
      'wss://proven/': { events: [note(500)] },
    });
    ctx.authorRelays = {
      get: (pubkey) =>
        pubkey === ALICE ? { read: [], write: ['wss://big/', 'wss://proven/'] }
          : pubkey === BOB ? { read: [], write: ['wss://big/'] }
            : undefined,
    };
    // 'proven' already served this feed once; 'big' covers both authors but never has.
    store.ingest([note(500)], 'wss://proven/');

    await engine.loadMore();

    expect(query.mock.calls[0][0]).toBe('wss://proven/');
  });

  it('asks a relay that answered empty after every relay not yet asked', async () => {
    const relays = { 'wss://barren/': { events: [] }, ...crowd(13, 20) };
    const { engine, query } = build(relays);

    await engine.loadMore();
    await settle();
    // Coverage ties; url order puts 'barren' in the first wave.
    expect(askedUrls(query)[0]).toBe('wss://barren/');

    query.mockClear();
    await engine.loadMore();
    // Everyone again — but 'barren' has served nothing, so it goes last.
    const second = askedUrls(query);
    expect(second).toHaveLength(14);
    expect(second.at(-1)).toBe('wss://barren/');
  });

  it('asks everyone on a poll too, not a slice', async () => {
    const { engine, query } = build(crowd(14, 5));
    await engine.loadMore();
    await settle();

    query.mockClear();
    await engine.poll();

    expect(askedUrls(query)).toHaveLength(14);
  });

  it('reads a relay that never served anything with a small check, and not again on the next page', async () => {
    const relays = { 'wss://barren/': { events: [] }, ...crowd(13, 5) };
    const { engine, query } = build(relays);
    await engine.loadMore();
    await settle();

    // Past the first wave it is only checked: enough to learn whether it carries anything.
    query.mockClear();
    await engine.loadMore();
    await settle();
    const checks = query.mock.calls.filter(([url]) => url === 'wss://barren/');
    expect(checks).toHaveLength(1);
    expect(checks[0]![1][0].limit).toBe(PROBE_LIMIT);

    // An empty check is not repeated page after page; the relay is looked at again later.
    query.mockClear();
    await engine.loadMore();
    await settle();
    expect(askedUrls(query)).not.toContain('wss://barren/');
  });

  it('promotes a check that comes back full to a proper read, at once', async () => {
    const { engine, query } = build(crowd(14, 5));
    await engine.loadMore();
    await settle();

    // r12 and r13 sat past the first wave: a check of five each, then the full read.
    for (const url of ['wss://r12/', 'wss://r13/']) {
      expect(query.mock.calls.filter(([asked]) => asked === url).map(([, f]) => f[0].limit))
        .toEqual([PROBE_LIMIT, PAGE_LIMIT]);
    }
    expect(askedUrls(query)).toHaveLength(14);
  });

  it('asks the configured list for everyone, in filters of MAX_FILTER_AUTHORS', async () => {
    const authors = Array.from({ length: 450 }, (_, i) => i.toString(16).padStart(64, '0'));
    const { engine, query, ctx } = build(
      { 'wss://set-a/': { events: [] }, 'wss://set-b/': { events: [] } },
      { authors: () => authors },
    );
    ctx.mode = 'hybrid';
    ctx.discovery = ['wss://set-a/', 'wss://set-b/'];

    await engine.loadMore();

    expect(query.mock.calls.map(([url]) => url).sort()).toEqual(
      ['wss://set-a/', 'wss://set-a/', 'wss://set-a/', 'wss://set-b/', 'wss://set-b/', 'wss://set-b/'],
    );
    const slices = [MAX_FILTER_AUTHORS, MAX_FILTER_AUTHORS, authors.length - 2 * MAX_FILTER_AUTHORS];
    expect(query.mock.calls.map(([, filters]) => filters[0].authors?.length)).toEqual([...slices, ...slices]);
    // Across the slices, every author is asked exactly once per relay.
    const askedAuthors = query.mock.calls.flatMap(([, filters]) => filters[0].authors ?? []);
    expect(askedAuthors).toHaveLength(authors.length * 2);
    expect(new Set(askedAuthors).size).toBe(authors.length);
  });
});

describe('filling in', () => {
  /** One relay holding even timestamps, one holding odd ones that can be
   * made to answer after the page has sealed. */
  const transport = () => {
    let delay = 0;
    // Built once: a timestamp is always the same event, as on a real relay.
    const evens = Array.from({ length: 100 }, (_, i) => note(1000 - 2 * i));
    const odds = Array.from({ length: 100 }, (_, i) => note(999 - 2 * i, BOB));
    const query = vi.fn(async (url: string, filters: NostrFilter[]): Promise<RelayResult> => {
      const { until, limit = 100 } = filters[0];
      const odd = url === 'wss://odd/';
      if (odd && delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      const events = (odd ? odds : evens)
        .filter((e) => until === undefined || e.created_at <= until)
        .slice(0, limit);
      return { url, events, eose: true };
    });
    return { query, delay: (ms: number) => { delay = ms; } };
  };

  it('slots a later page’s late answer in by time — nothing is cancelled', async () => {
    vi.useFakeTimers();
    try {
      const net = transport();
      const { engine } = build(
        { 'wss://even/': { events: [] }, 'wss://odd/': { events: [] } },
        {},
        { query: net.query, pageWaitMs: 40 },
      );
      await engine.loadMore();
      // Page one is whole: both relays answered inside the window.
      const first = rendered(engine);
      expect(first.slice(0, 4)).toEqual([1000, 999, 998, 997]);
      expect(first).toEqual([...first].sort((a, b) => b - a));

      // Page two: the odd relay misses the deadline.
      net.delay(200);
      const second = engine.loadMore();
      await vi.advanceTimersByTimeAsync(40);
      await second;
      const sealed = engine.getState().pages[1]!.events.map((e) => e.created_at);
      expect(sealed.every((t) => t % 2 === 0)).toBe(true);

      // Its notes then slot in between their neighbours; the order is still time.
      await vi.advanceTimersByTimeAsync(200 + RECONCILE_MS + 1);
      const filled = engine.getState().pages[1]!.events.map((e) => e.created_at);
      expect(filled.slice(0, 4)).toEqual([950, 949, 948, 947]);
      expect(filled).toEqual([...filled].sort((a, b) => b - a));
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks a relay again when its REQ is cut off before EOSE — twice more, then it waits for the next window', async () => {
    let asks = 0;
    const query = vi.fn(async (url: string, filters: NostrFilter[]): Promise<RelayResult> => {
      const { until } = filters[0];
      const events = [url === 'wss://flaky/' ? note(941, BOB, 'f'.repeat(64)) : note(500)]
        .filter((e) => until === undefined || e.created_at <= until);
      if (url === 'wss://flaky/') asks += 1;
      // Cut off every time: what it had, and no EOSE.
      return { url, events, eose: url !== 'wss://flaky/' };
    });
    const { engine } = build(
      { 'wss://a/': { events: [] }, 'wss://flaky/': { events: [] } },
      {},
      { query },
    );

    await engine.loadMore();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(asks).toBe(1 + REASKS);
    // What it did deliver is on screen, in time order.
    expect(rendered(engine)).toEqual([941, 500]);
  });

  it('does not ask a relay again when it refused — only when it failed to finish', async () => {
    let asks = 0;
    const query = vi.fn(async (url: string, filters: NostrFilter[]): Promise<RelayResult> => {
      const { until } = filters[0];
      if (url !== 'wss://gated/') return { url, events: [note(500)].filter((e) => until === undefined || e.created_at <= until), eose: true };
      asks += 1;
      // CLOSED by the relay: asking again buys nothing.
      return { url, events: [], eose: false, refused: true };
    });
    const { engine } = build({ 'wss://a/': { events: [] }, 'wss://gated/': { events: [] } }, {}, { query });

    await engine.loadMore();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(asks).toBe(1);
  });
});

describe('the next page starts below this one', () => {
  it('steps down to the oldest note on screen when every answering relay ran dry but one stayed silent', async () => {
    const silent: FakeRelay = { events: [], eose: false };
    const { engine, query } = build({
      'wss://dry/': { events: [note(500), note(400)] },
      // Missed the deadline: no EOSE, nothing to show.
      'wss://silent/': silent,
    });

    await engine.loadMore();
    expect(rendered(engine)).toEqual([500, 400]);
    // The end is unproven while a relay never answered.
    expect(engine.getState().exhausted).toBe(false);

    // It comes back with newer notes than anything on screen.
    silent.events = [note(900)];
    silent.eose = true;
    query.mockClear();
    await engine.loadMore();

    // The re-ask starts at the oldest note on screen — a real timestamp.
    // -Infinity would go out as `until: null`, which relays ignore.
    const until = query.mock.calls.find(([url]) => url === 'wss://dry/')?.[1][0].until;
    expect(until).toBe(400);
    expect(JSON.stringify({ until })).not.toContain('null');
    // Nothing below it: the newer note is not slipped under older pages.
    expect(rendered(engine)).toEqual([500, 400]);
    expect(engine.getState().exhausted).toBe(true);
  });

  it('gives a REQ that waited for a slot its whole window, bounded at twice the wait', async () => {
    vi.useFakeTimers();
    try {
      // One REQ slot: the second relay cannot be sent until the first has answered.
      const oneSlot = createSlotLimiter({ interactive: 1, prefetch: 0, background: 0 }, 1);
      const query = vi.fn(async (url: string, filters: NostrFilter[]): Promise<RelayResult> => {
        const slow = url === 'wss://a-slow/';
        if (slow) await new Promise<void>((resolve) => setTimeout(resolve, 1_500));
        const { until, limit = 100 } = filters[0];
        const events = [note(slow ? 1_000 : 990)]
          .filter((e) => until === undefined || e.created_at <= until)
          .slice(0, limit);
        return { url, events, eose: true };
      });
      const { engine } = build(
        { 'wss://a-slow/': { events: [] }, 'wss://late/': { events: [] } },
        {},
        { query, pageWaitMs: 1_000, limiter: oneSlot },
      );

      const run = engine.loadMore();
      await vi.advanceTimersByTimeAsync(1_000);
      // The nominal deadline passed with nothing answered: the window is still open.
      expect(engine.getState().pages).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_000);
      await run;

      // The second REQ was sent at 1.5s, once the slot freed, and answered inside its own window.
      expect(rendered(engine)).toEqual([1_000, 990]);
    } finally {
      vi.useRealTimers();
    }
  });
});

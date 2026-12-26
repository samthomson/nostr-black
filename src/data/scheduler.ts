import type { NostrFilter } from '@nostrify/nostrify';
import { queryRelay } from '@/net/net';
import {
  store,
  eventKey,
  replaceableKey,
  addressableKey,
  type EntityKey,
  type EventStore,
} from './store';
import { routingContext } from './context';
import {
  MAX_FILTER_AUTHORS,
  myReadRelays,
  relayPlan,
  relayListGroups,
  replaceableGroups,
  usesOutbox,
  type RelayGroups,
  type RoutingContext,
} from './routing';
import { createSlotLimiter, LANES, rank, type Lane, type SlotLimiter } from './slots';
import { ENGAGEMENT_KINDS, REACTION_CAP } from './engagement';
import { THREAD_KINDS, THREAD_LIMIT } from './thread';
import { FEED_KINDS } from './feed/spec';
import { KIND_CONNECTION, KIND_PRIVATE_NOTE, KIND_PRIVATE_REPLY } from '@/lib/feedEncryption';

/**
 * The scheduler.
 *
 * The UI never requests anything; it declares a want. Wants are the dedupe
 * boundary — before the network, not in a cache key. Two hundred notes by
 * the same author declare the same profile want, and one filter goes out.
 *
 * See `docs/data-layer.md` § Wants and the scheduler.
 */

export type Want =
  /** `widen` (outbox mode): ask the author's whole write list, not only the
   * relays that already served their notes — the follow-up to a miss there. */
  | { type: 'profile'; pubkey: string; widen?: true }
  | { type: 'relayList'; pubkey: string }
  | { type: 'blossomServers'; pubkey: string } // the user's kind 10063 blossom server list (BUD-03)
  | { type: 'followList'; pubkey: string; widen?: true }
  | { type: 'muteList'; pubkey: string; widen?: true } // the user's kind 10000 mute list (NIP-51, content may be self-encrypted)
  | { type: 'event'; id: string; author?: string; hints?: readonly string[] }
  | { type: 'addressable'; kind: number; pubkey: string; d: string }
  | { type: 'engagement'; target: string }
  | { type: 'thread'; parent: string; author?: string }
  | { type: 'authorNotes'; pubkey: string }
  | { type: 'authorActivity'; pubkey: string }
  | { type: 'followers'; pubkey: string }
  | { type: 'connections'; derivedIdentityId: string } // our whole graph: kind 30378 by #c = derived_identity_id = H(my_sk ‖ label), known only to us
  | { type: 'connectionOffer'; d: string; offerer: string } // one pair's records: kind 30378 by #d = conn_addr(me, peer); `offerer` outboxes the query to their write relays
  | { type: 'privateNotes'; aliases: readonly string[]; peers: readonly string[] } // kinds 1370/1470 by #f = alias(peer, me) + self-alias; `peers` fans the query out
  | { type: 'privateReplies'; noteIds: readonly string[]; peers: readonly string[] } // kind 1470 (replies, reactions, revisions) by #n = note_id(reply CEK); `peers` fans the query out

export type { Lane };

export type ReplaceableWantType = 'profile' | 'relayList' | 'blossomServers' | 'followList' | 'muteList';

/** The wants that resolve to one replaceable event. */
type ReplaceableWant = Extract<Want, { type: ReplaceableWantType }>;

/** Others' kind 0 / 3 / 10000 — the lookups an outbox asks served-first. */
type ServedFirstWant = Extract<Want, { type: 'profile' | 'followList' | 'muteList' }>;

/** The same lookup, widened to the author's whole write list. */
const widenTo = (type: ServedFirstWant['type'], pubkey: string): Want =>
  type === 'profile' ? { type, pubkey, widen: true }
    : type === 'followList' ? { type, pubkey, widen: true }
      : { type, pubkey, widen: true };

const REPLACEABLE_KIND: Record<ReplaceableWantType, number> = {
  profile: 0,
  relayList: 10002,
  blossomServers: 10063,
  followList: 3,
  muteList: 10000,
};

/** How long a satisfied want stays fresh before it may be asked again.
 * For events this is the *miss* window: a hit is immutable and fresh
 * forever (see `fresh`), but a miss must re-ask on a window — never on
 * every mount, which would re-pend a settled "not found" each time the
 * note renders and spin its parent loader indefinitely. */
const STALE_MS: Record<Want['type'], number> = {
  profile: 15 * 60_000,
  relayList: 60 * 60_000,
  followList: 15 * 60_000,
  muteList: 15 * 60_000,
  blossomServers: 24 * 60 * 60_000,
  event: 5 * 60_000,
  addressable: 15 * 60_000,
  engagement: 5 * 60_000,
  thread: 2 * 60_000,
  authorNotes: 5 * 60_000,
  authorActivity: 5 * 60_000,
  followers: 15 * 60_000,
  connections: 2 * 60_000,
  connectionOffer: 2 * 60_000,
  privateNotes: 2 * 60_000,
  privateReplies: 2 * 60_000,
};

/** Pending wants accumulate this long, so a scrolling feed sends one batch. */
const DEBOUNCE_MS = 80;

export const AUTHOR_NOTES_LIMIT = 50;
/** Replaceable activity kinds: profile (0), contacts (3), relays (10002). */
export const ACTIVITY_KINDS = [0, 3, 10002];
export const ACTIVITY_LIMIT = 20;
export const FOLLOWER_CAP = 200;
export const CONNECTION_CAP = 200;
export const PRIVATE_NOTES_LIMIT = 50;
export const PRIVATE_REPLY_LIMIT = 200;

/**
 * Wants whose only correct routing is the user's own relays. Until our
 * NIP-65 relay list is resolved — synced, or settled as not existing —
 * these are held: never run on the discovery fallback, never settled.
 */
const SELF_ROUTED: ReadonlySet<Want['type']> = new Set([
  'connections',
  'connectionOffer',
  'privateNotes',
  'privateReplies',
]);

/**
 * The user's own kind 0/3 must not settle a miss on the discovery
 * fallback either: before the 10002 syncs they would be asked nowhere
 * useful, settle empty, and the staleness window would lock the miss in
 * even after routing becomes known. (Their own kind 10002 is the probe
 * that resolves routing, so it always runs.)
 */
const isSelfBootstrapWant = (want: Want, ctx: RoutingContext): boolean =>
  ctx.pubkey !== undefined &&
  (want.type === 'followList' || want.type === 'profile') &&
  want.pubkey === ctx.pubkey;

export const wantKey = (want: Want): string => {
  switch (want.type) {
    case 'profile':
    case 'relayList':
    case 'blossomServers':
    case 'followList':
    case 'muteList': {
      const wide = (want.type === 'profile' || want.type === 'followList' || want.type === 'muteList') && want.widen;
      return `${want.type}:${want.pubkey}${wide ? ':wide' : ''}`;
    }
    case 'event':
      return `event:${want.id}`;
    case 'addressable':
      return `a:${want.kind}:${want.pubkey}:${want.d}`;
    case 'engagement':
      return `engagement:${want.target}`;
    case 'thread':
      return `thread:${want.parent}`;
    case 'authorNotes':
      return `authorNotes:${want.pubkey}`;
    case 'authorActivity':
      return `authorActivity:${want.pubkey}`;
    case 'followers':
      return `followers:${want.pubkey}`;
    case 'connections':
      return `connections:${want.derivedIdentityId}`;
    case 'connectionOffer':
      return `connectionOffer:${want.d}`;
    case 'privateNotes':
      return `privateNotes:${[...want.aliases].sort().join(',')}`;
    case 'privateReplies':
      return `privateReplies:${[...want.noteIds].sort().join(',')}`;
  }
};

/**
 * The synthetic store entity whose settle means "this want's first run
 * finished" — the only observable for aggregates (engagement, thread):
 * their data lives in the ref index, not an entity. UI pending-state
 * reads settle on this key.
 */
export const settleOf = (target: string): EntityKey => `engagement:${target}`;

/** The store entity a want settles on. Aggregates use synthetic keys. */
export const wantEntity = (want: Want): EntityKey | undefined => {
  switch (want.type) {
    case 'profile':
    case 'relayList':
    case 'blossomServers':
    case 'followList':
    case 'muteList':
      return replaceableKey(REPLACEABLE_KIND[want.type], want.pubkey);
    case 'event':
      return eventKey(want.id);
    case 'addressable':
      return addressableKey(want.kind, want.pubkey, want.d);
    case 'engagement':
      return settleOf(want.target);
    case 'thread':
      return `thread:${want.parent}`;
    case 'authorNotes':
      return `authorNotes:${want.pubkey}`;
    case 'authorActivity':
      return `authorActivity:${want.pubkey}`;
    case 'followers':
      return `followers:${want.pubkey}`;
    case 'connections':
      return `connections:${want.derivedIdentityId}`;
    case 'connectionOffer':
      return `connectionOffer:${want.d}`;
    case 'privateNotes':
      return `privateNotes:${[...want.aliases].sort().join(',')}`;
    case 'privateReplies':
      return `privateReplies:${[...want.noteIds].sort().join(',')}`;
  }
};

interface Queued {
  want: Want;
  lane: Lane;
}

export interface Scheduler {
  want(want: Want, lane: Lane): void;
  promote(want: Want, lane: Lane): void;
  drop(want: Want): void;
  /** Re-run wants parked while our own routing was unresolved. */
  reroute(): void;
  /** Run the pending batch now instead of waiting out the debounce. */
  flush(): Promise<void>;
  /**
   * Make everything stale without disturbing work in progress. Wants
   * already declared stay declared — dropping them would strand a
   * component on a spinner it can never clear, since a mounted hook
   * declares its want once.
   */
  invalidate(): void;
  /** Forget everything. Full teardown, for tests. */
  reset(): void;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const chunk = <T,>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/** relay url → the pubkeys (or ids) that relay is being asked about. */
type Groups = Map<string, Set<string>>;

const addGroup = (groups: Groups, url: string, subjects: Iterable<string>): void => {
  const set = groups.get(url) ?? new Set<string>();
  for (const subject of subjects) set.add(subject);
  groups.set(url, set);
};

export const createScheduler = (
  target: EventStore = store,
  context: () => RoutingContext = routingContext,
  limiter: SlotLimiter = createSlotLimiter(),
): Scheduler => {
  const pending = new Map<string, Queued>();
  const satisfiedAt = new Map<string, number>();
  const inflight = new Set<string>();

  /** Our NIP-65 relay list is resolved once it has synced, or a lookup
   * settled that we publish none — the read state of our own kind 10002
   * entity, nothing else. */
  const isMyOwnRelayListKnown = (ctx: RoutingContext): boolean =>
    // The list never routes in set-relays mode, so nothing waits on it.
    ctx.mode === 'relays' ||
    ctx.myRelays.length > 0 ||
    (ctx.pubkey !== undefined &&
      (target.get(replaceableKey(REPLACEABLE_KIND.relayList, ctx.pubkey)).settledAt !== undefined
        || target.getReplaceable(REPLACEABLE_KIND.relayList, ctx.pubkey) !== undefined));


  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Batches in flight. Several run at once; a caller awaiting `flush()`
   * waits for all of them, so it sees its own wants settled even when a
   * concurrent batch (reroute, a retry timer) is the one running them. */
  const active = new Set<Promise<void>>();
  /** Misses whose routing was never correct (the author's kind 10002 was
   * unknown, so nothing went to their outbox), by want key. The entry
   * makes the next enqueue bypass the freshness dedupe once the list has
   * landed — one bounded re-ask at the outbox, then it is a verdict. */
  const awaitingRoute = new Map<string, number>();
  /** Distinct hint relays each event want was last asked at — a later
   * declaration with more hints re-asks even inside the freshness
   * window: the first ask ran before provenance landed, so its miss is
   * stale routing, not a verdict. */
  const askedHints = new Map<string, number>();

  const fresh = (want: Want): boolean => {
    const at = satisfiedAt.get(wantKey(want));
    if (at === undefined) return false;
    // An event hit is immutable: fresh forever. A miss goes stale on the
    // STALE_MS window like everything else, so its settled verdict holds
    // across remounts instead of re-pending every render.
    if (want.type === 'event' && target.getEvent(want.id)) return true;
    return Date.now() - at < STALE_MS[want.type];
  };

  /** The author whose kind 10002 this want's routing depends on — the
   * want types that can be misrouted while that list is unknown. */
  const routeOf = (want: Want, ctx: RoutingContext): string | undefined => {
    const author =
      want.type === 'event' ? want.author
        : want.type === 'profile' || want.type === 'authorNotes' || want.type === 'authorActivity'
          ? want.pubkey
          : undefined;
    if (author === undefined || author === ctx.pubkey) return author;
    return ctx.authorRelays.get(author) !== undefined ? author : undefined;
  };
  const enqueue = (want: Want, lane: Lane): void => {
    const key = wantKey(want);
    const retries = awaitingRoute.get(key);
    // A miss that was waiting on the author's relay list re-asks once the
    // list is known — regardless of the freshness window, which would
    // otherwise hold the 15-minute mark set by the misrouted first ask.
    // Two retries, then the miss is a verdict: the entry drops and the
    // normal staleness window takes over.
    const retriable =
      retries !== undefined && retries < 2 && routeOf(want, context()) !== undefined;
    if (retries !== undefined && !retriable) awaitingRoute.delete(key);
    if (retriable) awaitingRoute.set(key, retries + 1);
    const hintsGrew =
      want.type === 'event'
      && !target.getEvent(want.id)
      && satisfiedAt.has(key)
      && (askedHints.get(key) ?? 0) < new Set(want.hints ?? []).size;
    if (inflight.has(key) || (!retriable && !hintsGrew && fresh(want))) return;

    // Re-asking a missed event reopens the question: the UI pends while
    // this run is in flight instead of showing the earlier miss. A miss
    // is not a verdict — relays back off, connections race cold starts.
    const entity = wantEntity(want);
    if ((want.type === 'event' || retriable) && entity && target.get(entity).settledAt !== undefined) {
      target.unsettle(entity);
    }
    const queued = pending.get(key);
    if (queued) {
      // Already queued: the most urgent caller wins, and the best-known
      // routing wins — a later declaration may carry hints the first
      // one predates.
      if (rank(lane) < rank(queued.lane)) queued.lane = lane;
      if (
        want.type === 'event' && queued.want.type === 'event'
        && new Set(want.hints ?? []).size > new Set(queued.want.hints ?? []).size
      ) queued.want = want;
      return;
    }

    pending.set(key, { want, lane });
    if (timer === undefined) timer = setTimeout(() => void flush(), DEBOUNCE_MS);
  };

  /** One lane's batch must not outlive this, whatever relays do — the
   * settle that clears spinners waits on it. Covers queue wait and
   * query time both. */
  const LANE_DEADLINE_MS = 15_000;


  /** Which relays answered inside the lane deadline and which hung past
   * it. A hang past the deadline is an incomplete answer — the ingest
   * that lands late still counts, but the batch must not treat silence
   * as a verdict. */
  interface GroupOutcome {
    answered: readonly string[];
    timedOut: readonly string[];
  }

  /** One REQ per relay per chunk, ingested under the relay it came from.
   * The returned promise resolves when all jobs finish OR the lane
   * deadline passes — a relay that hangs (stalled circuit, silent
   * drop) resolves late and ingests into the next snapshot, never
   * blocks the settle. */
  const runGroups = async (
    lane: Lane,
    groups: RelayGroups,
    filterOf: (subjects: string[]) => NostrFilter,
    size: number = MAX_FILTER_AUTHORS,
  ): Promise<GroupOutcome> => {
    const jobs: Promise<void>[] = [];
    const slicesOf = new Map<string, number>();
    const finished = new Map<string, number>();

    for (const [url, subjects] of groups) {
      for (const slice of chunk([...subjects], size)) {
        slicesOf.set(url, (slicesOf.get(url) ?? 0) + 1);
        jobs.push((async () => {
          const release = await limiter.acquire(lane);
          try {
            target.ingest(await queryRelay(url, [filterOf(slice)], { timeoutMs: LANE_DEADLINE_MS }), url);
          } finally {
            release();
          }
          finished.set(url, (finished.get(url) ?? 0) + 1);
        })());
      }
    }

    await Promise.race([Promise.all(jobs), sleep(LANE_DEADLINE_MS)]);
    // A relay only counts as answered when every one of its slices came
    // back — one chunk replying while a sibling hangs is still an
    // incomplete answer for the hung slice's subjects.
    const answered = [...groups.keys()].filter((url) => finished.get(url) === slicesOf.get(url));
    const timedOut = [...groups.keys()].filter((url) => !answered.includes(url));
    return { answered, timedOut };
  };

  /** A timed-out relay leaves a batch's evidence incomplete. The settle
   * still runs — the UI shows whatever arrived — but the wants get a
   * bounded background re-ask instead of a staleness-window verdict
   * built on silence. Two retries, reset by a fully-answered batch or
   * by running out — a later declaration starts a fresh episode.
   * Wired everywhere except event wants: those already walk relay tiers
   * with fallbacks, so a hung tier is retried by the next one. */
  const RETRY_DELAY_MS = 2_000;
  const RETRY_MAX = 2;
  const retried = new Map<string, number>();
  const retryIncomplete = (outcome: GroupOutcome, wants: readonly Want[]): void => {
    if (outcome.timedOut.length === 0) {
      for (const want of wants) retried.delete(wantKey(want));
      return;
    }
    let due = false;
    for (const want of wants) {
      const key = wantKey(want);
      const attempts = retried.get(key) ?? 0;
      if (attempts >= RETRY_MAX) {
        retried.delete(key);
        continue;
      }
      retried.set(key, attempts + 1);
      pending.set(key, { want, lane: 'background' });
      due = true;
    }
    if (due && timer === undefined) timer = setTimeout(() => void flush(), RETRY_DELAY_MS);
  };

  /** Want keys routed served-first in the running batch — a miss there
   * widens, it is not waiting on a relay list. */
  const servedFirst = new Set<string>();

  /**
   * Outbox mode: where each author's notes have already been found, from
   * the store's provenance — the relays to ask for the rest of their data
   * before anywhere else. At most three per author, the ones that
   * returned the most; one scan for the whole batch.
   */
  const servedBy = (pubkeys: readonly string[]): ReadonlyMap<string, readonly string[]> | undefined => {
    if (pubkeys.length === 0 || !usesOutbox(context())) return undefined;
    const counts = new Map<string, Map<string, number>>();
    for (const event of target.queryByAuthors(pubkeys, FEED_KINDS)) {
      const mine = counts.get(event.pubkey) ?? new Map<string, number>();
      for (const url of target.get(eventKey(event.id)).foundOn ?? []) {
        mine.set(url, (mine.get(url) ?? 0) + 1);
      }
      counts.set(event.pubkey, mine);
    }
    const served = new Map<string, readonly string[]>();
    for (const [pubkey, mine] of counts) {
      served.set(pubkey, [...mine].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([url]) => url));
    }
    return served;
  };

  /** A finished run settles its own wants, and only its own. Settling
   * comes after ingest, so a component never sees "asked and missing" in
   * the same tick that the answer arrived. */
  const settleWants = (wants: readonly Want[]): void => {
    const now = Date.now();
    const ctx = context();
    const settled: EntityKey[] = [];
    let selfRelayListSettled = false;
    for (const want of wants) {
      const key = wantKey(want);
      inflight.delete(key);
      // A miss whose routing was never correct — the author's kind 10002
      // was unknown, so nothing went to their outbox — is not a verdict.
      // It joins awaitingRoute: the next enqueue re-asks at the outbox
      // once the list lands (bounded, see enqueue). Only an outbox can
      // misroute; the other modes asked the one read set there is.
      const misrouted =
        usesOutbox(ctx) &&
        // Served first was the right route; a miss there widens, see the
        // replaceable runner — it is not waiting on a relay list.
        !servedFirst.has(key) &&
        !target.get(wantEntity(want) ?? '')?.event &&
        want.type !== 'relayList' &&
        routeOf(want, ctx) === undefined &&
        (want.type === 'event'
          ? !!want.author
          : want.type === 'profile' || want.type === 'authorNotes' || want.type === 'authorActivity');
      servedFirst.delete(key);
      if (misrouted) awaitingRoute.set(key, awaitingRoute.get(key) ?? 0);
      if (want.type === 'event') askedHints.set(key, new Set(want.hints ?? []).size);
      if (want.type === 'relayList' && want.pubkey === ctx.pubkey) selfRelayListSettled = true;
      satisfiedAt.set(key, now);
      const entity = wantEntity(want);
      if (entity) settled.push(entity);
    }
    target.settle(settled, now);
    // Our own relay list settling (found or definitively absent) is what
    // held private wants were waiting for.
    if (selfRelayListSettled) reroute();
  };

  const runLane = async (lane: Lane, batch: readonly Queued[], ctx: RoutingContext): Promise<void> => {
    /** The lane's wants of one type. */
    const of = <W extends Want>(type: W['type']): W[] =>
      batch.map((q) => q.want).filter((w): w is W => w.type === type);
    const pubkeysOf = (type: ReplaceableWantType): string[] =>
      of<ReplaceableWant>(type).map((want) => want.pubkey);

    // Every runner below is independent: each settles its own wants the
    // moment it finishes, so a relay hanging on a background lookup never
    // holds an interactive avatar's spinner.
    const jobs: Promise<void>[] = [];
    const run = (wants: readonly Want[], job: () => Promise<void>): void => {
      if (wants.length === 0) return;
      // A rejection here is our bug, not a relay's (queryRelay already
      // resolves empty on relay errors): surface it, and settle anyway —
      // swallowing it silently would ship it; wedging on it would freeze
      // every later want behind a dead promise.
      jobs.push(
        job()
          .catch((error: unknown) => console.error('[scheduler] run failed:', error))
          .then(() => settleWants(wants)),
      );
    };

    // Kind 0 / 3 / 10000 and kind 10002 / 10063: routed by the policy
    // module, one batched filter per relay.
    for (const type of ['profile', 'followList', 'muteList'] as const) {
      const wants = of<ServedFirstWant>(type);
      run(wants, async () => {
        const fresh = wants.filter((want) => want.widen !== true).map((want) => want.pubkey);
        const wide = wants.filter((want) => want.widen === true).map((want) => want.pubkey);
        // Outbox mode: an author whose notes already came from certain
        // relays is asked there, and only there to begin with.
        const first = replaceableGroups(ctx, fresh, servedBy(fresh));
        const rest = replaceableGroups(ctx, wide);
        const groups: Groups = new Map();
        for (const [url, subjects] of [...first.groups, ...rest.groups]) addGroup(groups, url, subjects);
        // Outbox mode only: whoever could not be routed gets their kind
        // 10002 queued, so the next ask lands on their outbox.
        for (const pubkey of first.unroutable) enqueue({ type: 'relayList', pubkey }, 'background');
        for (const pubkey of first.narrow) servedFirst.add(`${type}:${pubkey}`);
        const outcome = await runGroups(lane, groups, (authors) => ({
          kinds: [REPLACEABLE_KIND[type]],
          authors,
        }));
        retryIncomplete(outcome, wants);
        // Every relay answered and the author is still missing: those
        // relays carry their notes but not this. The rest of their write
        // list gets one ask, in the same lane — this is on someone's screen.
        if (outcome.timedOut.length === 0) {
          for (const pubkey of first.narrow) {
            if (target.get(replaceableKey(REPLACEABLE_KIND[type], pubkey)).event) continue;
            enqueue(widenTo(type, pubkey), lane);
          }
        }
      });
    }
    for (const type of ['relayList', 'blossomServers'] as const) {
      const wants = of<ReplaceableWant>(type);
      run(wants, async () => {
        const outcome = await runGroups(
          lane,
          relayListGroups(ctx, pubkeysOf(type)),
          (authors) => ({ kinds: [REPLACEABLE_KIND[type]], authors }),
        );
        retryIncomplete(outcome, wants);
      });
    }

    const events = of<Extract<Want, { type: 'event' }>>('event');
    run(events, () => runEventWants(lane, ctx, events));
    const addressables = of<Extract<Want, { type: 'addressable' }>>('addressable');
    run(addressables, () => runAddressableWants(lane, ctx, addressables));
    const engagement = of<Extract<Want, { type: 'engagement' }>>('engagement');
    run(engagement, () => runEngagementWants(lane, ctx, engagement));
    const threads = of<Extract<Want, { type: 'thread' }>>('thread');
    run(threads, () => runThreadWants(lane, ctx, threads));
    const authorNotes = of<Extract<Want, { type: 'authorNotes' }>>('authorNotes');
    run(authorNotes, () => runAuthorNotesWants(lane, ctx, authorNotes));
    const authorActivity = of<Extract<Want, { type: 'authorActivity' }>>('authorActivity');
    run(authorActivity, () => runAuthorActivityWants(lane, ctx, authorActivity));
    const followers = of<Extract<Want, { type: 'followers' }>>('followers');
    run(followers, () => runFollowerWants(lane, ctx, followers));

    const connections = of<Extract<Want, { type: 'connections' }>>('connections');
    run(connections, () => runTagWants(
      lane,
      ctx,
      connections,
      [...new Set(connections.map((w) => w.derivedIdentityId))],
      (ids) => ({ kinds: [KIND_CONNECTION], '#c': ids, limit: CONNECTION_CAP * ids.length }),
      20,
    ));
    const offers = of<Extract<Want, { type: 'connectionOffer' }>>('connectionOffer');
    run(offers, () => runTagWants(
      lane,
      ctx,
      offers,
      [...new Set(offers.map((w) => w.d))],
      (ids) => ({ kinds: [KIND_CONNECTION], '#d': ids }),
      20,
      [...new Set(offers.map((w) => w.offerer))],
    ));
    const privateNotes = of<Extract<Want, { type: 'privateNotes' }>>('privateNotes');
    run(privateNotes, () => runTagWants(
      lane,
      ctx,
      privateNotes,
      [...new Set(privateNotes.flatMap((w) => w.aliases))],
      (aliases) => ({ kinds: [KIND_PRIVATE_NOTE, KIND_PRIVATE_REPLY], '#f': aliases, limit: PRIVATE_NOTES_LIMIT }),
      50,
      [...new Set(privateNotes.flatMap((w) => w.peers))],
    ));
    const privateReplies = of<Extract<Want, { type: 'privateReplies' }>>('privateReplies');
    run(privateReplies, () => runTagWants(
      lane,
      ctx,
      privateReplies,
      [...new Set(privateReplies.flatMap((w) => w.noteIds))],
      (ids) => ({ kinds: [KIND_PRIVATE_REPLY], '#n': ids, limit: PRIVATE_REPLY_LIMIT }),
      50,
      [...new Set(privateReplies.flatMap((w) => w.peers))],
    ));

    await Promise.all(jobs);
  };
  const runEventWants = async (
    lane: Lane,
    ctx: RoutingContext,
    wants: Extract<Want, { type: 'event' }>[],
  ): Promise<void> => {
    // Only an outbox needs the author's kind 10002 to know where to ask.
    if (usesOutbox(ctx)) {
      for (const want of wants) {
        if (want.author && !ctx.authorRelays.get(want.author)) {
          enqueue({ type: 'relayList', pubkey: want.author }, 'background');
        }
      }
    }

    // Tiers run in order (relayPlan's contract): the hint and our-read
    // tiers ask the relays that plausibly hold the event; discovery is
    // asked only about the ids every earlier tier missed. A hit stops
    // the walk — no broader ask, no discovery round, for a found id.
    const remaining = new Set(wants);
    const depth = Math.max(
      ...wants.map((want) => relayPlan({
        kind: 'resolveById',
        id: want.id,
        author: want.author,
        hints: want.hints ?? [],
      }, ctx).tiers.length),
    );
    for (let tier = 0; tier < depth && remaining.size > 0; tier += 1) {
      const groups: Groups = new Map();
      for (const want of remaining) {
        const plan = relayPlan({
          kind: 'resolveById',
          id: want.id,
          author: want.author,
          hints: want.hints ?? [],
        }, ctx);
        for (const url of plan.tiers[tier]?.groups.keys() ?? []) addGroup(groups, url, [want.id]);
      }
      if (groups.size === 0) continue;
      await runGroups(lane, groups, (ids) => ({ ids }), 50);
      for (const want of [...remaining]) {
        if (target.getEvent(want.id)) remaining.delete(want);
      }
    }
  };

  const runAddressableWants = async (
    lane: Lane,
    ctx: RoutingContext,
    wants: Extract<Want, { type: 'addressable' }>[],
  ): Promise<void> => {
    await Promise.all(wants.map(async (want) => {
      const plan = relayPlan({ kind: 'oneAuthor', pubkey: want.pubkey }, ctx);
      const groups: Groups = new Map();
      for (const tier of plan.tiers) {
        for (const url of tier.groups.keys()) addGroup(groups, url, [want.pubkey]);
      }
      retryIncomplete(await runGroups(lane, groups, (authors) => ({
        kinds: [want.kind],
        authors,
        '#d': [want.d],
      }), 1), [want]);
    }));
  };

  const runEngagementWants = async (
    lane: Lane,
    ctx: RoutingContext,
    wants: Extract<Want, { type: 'engagement' }>[],
  ): Promise<void> => {
    // Where a note's responses are asked. Two sources: where the note was
    // found (its author's outbox, capped at three — every relay that ever
    // served it does not need re-asking), plus the note author's NIP-65
    // read relays — their inbox, where polite clients publish replies so
    // the author actually sees them.
    const targets = wants.map((want) => {
      const foundOn = (target.get(eventKey(want.target)).foundOn ?? []).slice(0, 3);
      const author = target.getEvent(want.target)?.pubkey;
      const inbox = author ? (ctx.authorRelays.get(author)?.read ?? []) : [];
      const relays = [...new Set([...foundOn, ...inbox])];
      return {
        id: want.target,
        foundOn: relays.length > 0 ? relays : myReadRelays(ctx),
      };
    });

    const plan = relayPlan({ kind: 'engagement', targets }, ctx);
    const groups: Groups = new Map();
    for (const tier of plan.tiers) {
      for (const [url, ids] of tier.groups) addGroup(groups, url, ids);
    }

    retryIncomplete(await runGroups(
      lane,
      groups,
      (ids) => ({
        kinds: [...ENGAGEMENT_KINDS],
        '#e': ids,
        limit: Math.min(REACTION_CAP * ids.length, 2000),
      }),
      50,
    ), wants);
  };

  const runThreadWants = async (
    lane: Lane,
    ctx: RoutingContext,
    wants: Extract<Want, { type: 'thread' }>[],
  ): Promise<void> => {
    await Promise.all(wants.map(async (want) => {
      const foundOn = target.get(eventKey(want.parent)).foundOn ?? [];
      const plan = relayPlan({
        kind: 'engagement',
        targets: [{ id: want.parent, foundOn }],
        rootAuthor: want.author,
      }, ctx);
      const groups: Groups = new Map();
      for (const tier of plan.tiers) {
        for (const [url, ids] of tier.groups) addGroup(groups, url, ids);
      }
      retryIncomplete(await runGroups(
        lane,
        groups,
        (ids) => ({
          kinds: [...THREAD_KINDS],
          '#e': ids,
          limit: THREAD_LIMIT * ids.length,
        }),
        50,
      ), [want]);
    }));
  };

  const runAuthorNotesWants = async (
    lane: Lane,
    ctx: RoutingContext,
    wants: Extract<Want, { type: 'authorNotes' }>[],
  ): Promise<void> => {
    // Outbox, same as the feed — not identity bootstrap. Own notes queried
    // on discovery (or not at all) is how a profile can be empty while the
    // same notes sit on the follows feed.
    const groups: Groups = new Map();
    for (const want of wants) {
      const plan = relayPlan({ kind: 'oneAuthor', pubkey: want.pubkey }, ctx);
      for (const tier of plan.tiers) {
        for (const [url, authors] of tier.groups) addGroup(groups, url, authors);
      }
    }
    retryIncomplete(await runGroups(
      lane,
      groups,
      (authors) => ({
        kinds: [...FEED_KINDS],
        authors,
        limit: AUTHOR_NOTES_LIMIT * authors.length,
      }),
    ), wants);
  };

  const runAuthorActivityWants = async (
    lane: Lane,
    ctx: RoutingContext,
    wants: Extract<Want, { type: 'authorActivity' }>[],
  ): Promise<void> => {
    // Same outbox as notes, but the replaceable kinds — the activity
    // timeline (profile edits, follow changes, relay changes).
    const groups: Groups = new Map();
    for (const want of wants) {
      const plan = relayPlan({ kind: 'oneAuthor', pubkey: want.pubkey }, ctx);
      for (const tier of plan.tiers) {
        for (const [url, authors] of tier.groups) addGroup(groups, url, authors);
      }
    }
    retryIncomplete(await runGroups(
      lane,
      groups,
      (authors) => ({
        kinds: ACTIVITY_KINDS,
        authors,
        limit: ACTIVITY_LIMIT * authors.length,
      }),
    ), wants);
  };

  const runFollowerWants = async (
    lane: Lane,
    ctx: RoutingContext,
    wants: Extract<Want, { type: 'followers' }>[],
  ): Promise<void> => {
    const groups: Groups = new Map();
    for (const want of wants) {
      const plan = relayPlan({ kind: 'oneAuthor', pubkey: want.pubkey }, ctx);
      for (const tier of plan.tiers) {
        for (const url of tier.groups.keys()) addGroup(groups, url, [want.pubkey]);
      }
    }
    retryIncomplete(await runGroups(
      lane,
      groups,
      (pubkeys) => ({
        kinds: [3],
        '#p': pubkeys,
        limit: FOLLOWER_CAP,
      }),
      1,
    ), wants);
  };

  /**
   * Private-feed kinds live on our read relays and on our connections'
   * write relays — outbox on the peer's real pubkey from the connection
   * payload, never on the burner (a burner has no relay list, and asking
   * strangers' relays would leak the alias tags). Peers whose NIP-65 list
   * we lack are asked for on ours, and a relay-list want is queued so the
   * next pass is outbox-correct.
   */
  const privateRelayGroups = (ctx: RoutingContext, peers: readonly string[]): Set<string> => {
    const urls = new Set(myReadRelays(ctx));
    for (const peer of peers) {
      const write = ctx.authorRelays.get(peer)?.write ?? [];
      if (write.length > 0) {
        for (const url of write) urls.add(url);
      } else {
        enqueue({ type: 'relayList', pubkey: peer }, 'background');
      }
    }
    return urls;
  };

  const runTagWants = async (
    lane: Lane,
    ctx: RoutingContext,
    wants: readonly Want[],
    subjects: string[],
    filterOf: (slice: string[]) => NostrFilter,
    size: number,
    peers: readonly string[] = [],
  ): Promise<void> => {
    if (subjects.length === 0) return;
    const groups: Groups = new Map();
    for (const url of privateRelayGroups(ctx, peers)) addGroup(groups, url, subjects);
    retryIncomplete(await runGroups(lane, groups, filterOf, size), wants);
  };

  /** Our relay list changed (synced, account switched) or the network
   * mode did: run whatever was held waiting for it. */
  const reroute = (): void => {
    void flush();
  };

  const flush = async (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }

    // Wants that must wait for our own relay list are held in pending —
    // never run on the discovery fallback, never settled — until reroute().
    const held = context();
    const batch: Queued[] = [];
    for (const [key, q] of pending) {
      const waitsForOwnRelays =
        SELF_ROUTED.has(q.want.type) || isSelfBootstrapWant(q.want, held);
      if (waitsForOwnRelays && !isMyOwnRelayListKnown(held)) continue;
      pending.delete(key);
      batch.push(q);
    }
    if (batch.length === 0) {
      await Promise.all([...active]);
      return;
    }
    for (const { want } of batch) inflight.add(wantKey(want));

    // Lanes run concurrently; the slot limiter is what orders them, so a
    // background poll cannot hold a slot an interactive avatar needs.
    // Batches do too: a want declared while another batch is in flight
    // starts now instead of queueing behind its slowest lane. Dedupe is
    // per want (`inflight`), never per batch.
    const run: Promise<void> = Promise.all(
      LANES.map((lane) =>
        runLane(lane, batch.filter((q) => q.lane === lane), held)
          .catch((error: unknown) => console.error('[scheduler] lane failed:', error)),
      ),
    ).then(() => undefined);
    active.add(run);
    try {
      await Promise.all([...active]);
    } finally {
      active.delete(run);
    }
  };
  return {
    want: enqueue,

    promote: (want, lane) => {
      const queued = pending.get(wantKey(want));
      if (queued && rank(lane) < rank(queued.lane)) queued.lane = lane;
      else if (!queued) enqueue(want, lane);
    },

    drop: (want) => {
      pending.delete(wantKey(want));
    },

    reroute,

    flush,

    invalidate: () => {
      satisfiedAt.clear();
    },

    reset: () => {
      clearTimeout(timer);
      timer = undefined;
      pending.clear();
      inflight.clear();
      satisfiedAt.clear();
      awaitingRoute.clear();
      askedHints.clear();
      retried.clear();
      active.clear();
    },
  };


};

export const scheduler: Scheduler = createScheduler();

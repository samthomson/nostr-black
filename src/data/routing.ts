import { buildRelayGroups, type RelayList } from '@/lib/outbox';

/**
 * Relay selection policy. The only module in the app that decides which
 * relays a request goes to.
 *
 * Pure: no hooks, no context, no network. Callers supply the world
 * (`RoutingContext`) and an `Intent`, and get back a plan.
 *
 * See `docs/data-layer.md` for the reasoning behind each intent.
 */

/**
 * How this app reaches the network — the settings "network mode".
 *
 * - `outbox`: everyone's events are read where they publish (NIP-65).
 * - `hybrid`: our own events stay on our NIP-65 relays; everything else
 *   is read from the configured relay list.
 * - `relays`: everything through the configured relay list. The NIP-65
 *   list is still shown in settings, but never routes.
 */
export type NetworkMode = 'outbox' | 'hybrid' | 'relays';

export const DEFAULT_NETWORK_MODE: NetworkMode = 'outbox';

/** A relay entry from the user's own NIP-65 list. */
export interface RelayEntry {
  url: string;
  read: boolean;
  write: boolean;
}

/** What the app knows about itself: who we are, where *we* read and write, and how we reach the network. */
export interface SelfRelays {
  /** The logged-in user, if any. Their own lookups route differently. */
  pubkey?: string;
  /** The user's NIP-65 list as synced. Empty until the first sync lands. */
  myRelays: readonly RelayEntry[];
  /** The configured relay list — discovery in outbox mode, the read set in the others. */
  discovery: readonly string[];
  mode: NetworkMode;
}

/**
 * Where other people publish, from their kind 10002. Lookup is the only
 * operation: a miss is a miss, never a fetch.
 */
export interface AuthorRelays {
  get(pubkey: string): RelayList | undefined;
}

/** Self, plus what we know about where other people publish. */
export interface RoutingContext extends SelfRelays {
  authorRelays: AuthorRelays;
}

/**
 * Subjects a relay is being asked about — pubkeys or event ids depending on
 * the intent. Empty means the request carries no per-relay narrowing.
 */
export type Subjects = readonly string[];

/** relay url → the subjects that relay is being asked about. */
export interface RelayTier {
  groups: ReadonlyMap<string, Subjects>;
}

/** Tiers are attempted in order; a later tier only runs if earlier ones came up empty. */
export interface RelayPlan {
  tiers: readonly RelayTier[];
}

export type Intent =
  /** The user's own kind 0 / 3 / 10002, before anything else is known. */
  | { kind: 'bootstrap'; pubkey: string }
  /** Feed: many authors at once, via each author's declared write relays. */
  | { kind: 'manyAuthors'; authors: readonly string[] }
  /** One author's own events. */
  | { kind: 'oneAuthor'; pubkey: string; hints?: readonly string[] }
  /** A specific event, by id. */
  | { kind: 'resolveById'; id: string; author?: string; hints?: readonly string[] }
  /** Replies and reactions to notes we already hold. */
  | {
      kind: 'engagement';
      targets: readonly { id: string; foundOn: readonly string[] }[];
      /** Set only for an opened thread — adds the root author's inbox. */
      rootAuthor?: string;
    }
  | {
      kind: 'publish';
      /** The event's kind — selects the discoverable-kind widening. */
      eventKind: number;
      /** Present for engagement (reply, reaction, repost — and the
       *  deletions that take them back): the parent note's audience.
       *  A tagged event addresses its author's inbox and everyone
       *  already reading the note, wherever it circulates — delivered
       *  alongside our write relays. */
      parent?: { foundOn: readonly string[]; author?: string };
    };

/**
 * Kinds whose whole purpose is to be findable by strangers, so publishing
 * them to discovery is the point rather than a leak.
 */
export const DISCOVERABLE_KINDS: ReadonlySet<number> = new Set([0, 3, 10002, 10063]);

/** Relays reject enormous filters; split the author list past this. */
export const MAX_FILTER_AUTHORS = 200;

/**
 * One spelling per relay. NIP-65 lists mix `wss://relay.example`,
 * `wss://relay.example/`, `wss://Relay.Example/` and an explicit `:443` —
 * in real lists a quarter of the distinct urls are the same relay written
 * twice — and every spelling would otherwise be its own connection, its
 * own request and its own line in the status bar. Host case, default port
 * and the empty path are normalised; a path and a query (`?token=…`,
 * private relays) are kept.
 *
 * Relay URLs reach us from event tags and are attacker-controlled.
 * Anything that is not a websocket URL never becomes a connection.
 */
export const canonicalRelayUrl = (raw: string): string | undefined => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return undefined;
  if (!url.hostname) return undefined;
  return `${url.protocol}//${url.host}${url.pathname || '/'}${url.search}`;
};

/** Distinct, canonical, websocket-only. */
const clean = (urls: Iterable<string>): string[] => [
  ...new Set([...urls].map(canonicalRelayUrl).filter((u): u is string => u !== undefined)),
];

/** Whether reads follow each author's own outbox. */
export const usesOutbox = (ctx: Pick<RoutingContext, 'mode'>): boolean => ctx.mode === 'outbox';

/** The user's own read relays, falling back to discovery until synced. */
export const myReadRelays = (self: SelfRelays): string[] => {
  if (self.mode === 'relays') return clean(self.discovery);
  const mine = clean(self.myRelays.filter((r) => r.read).map((r) => r.url));
  return mine.length > 0 ? mine : clean(self.discovery);
};

/** The user's own write relays, falling back to discovery until synced. */
export const myWriteRelays = (self: SelfRelays): string[] => {
  if (self.mode === 'relays') return clean(self.discovery);
  const mine = clean(self.myRelays.filter((r) => r.write).map((r) => r.url));
  return mine.length > 0 ? mine : clean(self.discovery);
};

/**
 * Coverage order: most subjects first, then url for stability. Only applies
 * where relays differ in how much they cover — asking the widest relay
 * first means later ones may already be satisfied.
 */
const byCoverage = (groups: Map<string, string[]>): ReadonlyMap<string, Subjects> =>
  new Map(
    [...groups.entries()].sort(
      (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
    ),
  );

/**
 * Every relay in the tier asked about the same subjects. Caller order is
 * preserved — coverage is equal everywhere here, so the only meaningful
 * ordering is the precedence the intent asked for (ours before discovery,
 * the author's own relays before hints).
 */
const uniform = (urls: Iterable<string>, subjects: Subjects): RelayTier => {
  const groups = new Map<string, Subjects>();
  for (const url of clean(urls)) groups.set(url, [...subjects]);
  return { groups };
};

const authorWrite = (ctx: RoutingContext, pubkey: string | undefined): string[] =>
  pubkey ? clean(ctx.authorRelays.get(pubkey)?.write ?? []) : [];

const authorRead = (ctx: RoutingContext, pubkey: string | undefined): string[] =>
  pubkey ? clean(ctx.authorRelays.get(pubkey)?.read ?? []) : [];

export const relayPlan = (intent: Intent, ctx: RoutingContext): RelayPlan => {
  switch (intent.kind) {
    case 'bootstrap': {
      // A warm start already knows where we write, so ask there too. On a
      // cold start myWriteRelays falls back to discovery, which makes this
      // discovery-only — exactly as intended when nothing is known yet.
      return {
        tiers: [uniform([...myWriteRelays(ctx), ...ctx.discovery], [intent.pubkey])],
      };
    }

    case 'manyAuthors': {
      // Outbox: each relay is asked only about the authors that declared it.
      // Authors with no NIP-65 list are not queried at all — we never widen
      // to a firehose to cover them.
      if (usesOutbox(ctx)) {
        const groups = buildRelayGroups([...intent.authors], ctx.authorRelays);
        const cleaned = new Map<string, string[]>();
        for (const [raw, authors] of groups) {
          const url = canonicalRelayUrl(raw);
          if (!url) continue;
          cleaned.set(url, [...new Set([...(cleaned.get(url) ?? []), ...authors])]);
        }
        return { tiers: cleaned.size > 0 ? [{ groups: byCoverage(cleaned) }] : [] };
      }
      // Otherwise one read set holds everyone: the caller splits the author
      // list at MAX_FILTER_AUTHORS.
      return { tiers: [uniform(ctx.discovery, intent.authors)] };
    }

    case 'oneAuthor': {
      // Not following outboxes, the configured list is where everyone's
      // events live; our own are also on our write relays.
      if (!usesOutbox(ctx)) {
        const own = intent.pubkey === ctx.pubkey ? myWriteRelays(ctx) : [];
        return { tiers: [uniform([...own, ...ctx.discovery], [intent.pubkey])] };
      }
      // Own notes live on our write relays even before a kind 10002 is in
      // the store — that list is already in `myRelays`. Strangers still
      // route only by their published outbox.
      const own = clean([
        ...authorWrite(ctx, intent.pubkey),
        ...(intent.pubkey === ctx.pubkey ? myWriteRelays(ctx) : []),
        ...(intent.hints ?? []),
      ]);
      const tiers: RelayTier[] = [];
      if (own.length > 0) tiers.push(uniform(own, [intent.pubkey]));
      tiers.push(uniform(myReadRelays(ctx), [intent.pubkey]));
      return { tiers };
    }

    case 'resolveById': {
      // Hints first: a reply usually lives on the same relays as its parent.
      const tiers: RelayTier[] = [];
      const hints = clean(intent.hints ?? []);
      if (hints.length > 0) tiers.push(uniform(hints, [intent.id]));
      // Not following outboxes, the configured list is the only other place.
      if (!usesOutbox(ctx)) {
        tiers.push(uniform(ctx.discovery, [intent.id]));
        return { tiers };
      }
      // Our own read relays before the author's, because they are few, warm,
      // and need no kind 10002 lookup to discover.
      tiers.push(uniform(myReadRelays(ctx), [intent.id]));
      const write = authorWrite(ctx, intent.author);
      if (write.length > 0) tiers.push(uniform(write, [intent.id]));
      // Discovery last: an id without relay hints can only be found by
      // asking broadly once the targeted tiers miss — longforms and other
      // kinds published on outboxes we don't have mapped.
      tiers.push(uniform(clean(ctx.discovery), [intent.id]));
      return { tiers };
    }

    case 'engagement': {
      // One batch, full overlap: every relay in the union gets every
      // target id. A relay holding none of them answers EOSE immediately,
      // so the wider filter costs nothing — and no single slow relay can
      // orphan one target's counts, because any answering relay supplies
      // everything it has. Asking each relay only about the notes it
      // served bought nothing (same REQ count) and made one timeout erase
      // one note's counts for the staleness window.
      const ids = intent.targets.map((t) => t.id);
      const relays = [...new Set(intent.targets.flatMap((t) => clean(t.foundOn)))];
      const tiers: RelayTier[] = relays.length > 0 ? [uniform(relays, ids)] : [];

      // Only for an opened thread, where completeness outweighs cost.
      const inbox = authorRead(ctx, intent.rootAuthor);
      if (inbox.length > 0) tiers.push(uniform(inbox, ids));
      return { tiers };
    }

    case 'publish': {
      // Not following outboxes, every broadcast goes to the configured list
      // plus our write relays — nothing narrower.
      if (!usesOutbox(ctx)) {
        return { tiers: [uniform([...myWriteRelays(ctx), ...ctx.discovery], [])] };
      }
      // The audience: our followers read our outbox. An event that tags
      // someone (a reply, reaction, repost — or the deletion that takes
      // one back) also addresses the tagged person's inbox and everyone
      // already reading the parent note, wherever it circulates.
      const targets = new Set(myWriteRelays(ctx));
      if (DISCOVERABLE_KINDS.has(intent.eventKind)) {
        for (const url of ctx.discovery) targets.add(url);
      }
      if (intent.parent) {
        for (const url of intent.parent.foundOn) targets.add(url);
        for (const url of authorRead(ctx, intent.parent.author)) targets.add(url);
      }
      return { tiers: [uniform(targets, [])] };
    }
  }
};

/** Every relay in a plan, deduped, tier order preserved. */
export const flattenPlan = (plan: RelayPlan): string[] => [
  ...new Set(plan.tiers.flatMap((t) => [...t.groups.keys()])),
];

/** The relays in one tier, in plan order. */
export const tierRelays = (tier: RelayTier): string[] => [...tier.groups.keys()];

/** relay url → every subject that relay is being asked about, across tiers. */
export type RelayGroups = ReadonlyMap<string, ReadonlySet<string>>;

const collect = (groups: Map<string, Set<string>>, tier: RelayTier | undefined): void => {
  for (const [url, subjects] of tier?.groups ?? []) {
    const set = groups.get(url) ?? new Set<string>();
    for (const subject of subjects) set.add(subject);
    groups.set(url, set);
  }
};

/** The user's own identity events: their write relays plus discovery. */
const bootstrapTier = (ctx: RoutingContext): RelayTier | undefined =>
  ctx.pubkey ? relayPlan({ kind: 'bootstrap', pubkey: ctx.pubkey }, ctx).tiers[0] : undefined;

/**
 * Where others' kind 0 / 3 / 10000 are asked for. Outbox mode asks each
 * author's declared write relays; the others have one read set. Our own
 * ride the bootstrap relays either way.
 *
 * Outbox mode, served first: an author whose notes already came from
 * certain relays (`served`, from the store's provenance) is asked there
 * and nowhere else to begin with — those relays carry the author's data
 * and their connections are warm — and is reported in `narrow` so the
 * caller can widen to the whole write list if the answer is a miss. An
 * author's notes are usually found on one or two of the six relays they
 * declare; asking all six for a profile, for every author ever seen, was
 * more requests than the feed.
 *
 * Outbox mode also returns the authors it could not route: they are asked
 * on our read relays so a profile is not blank until the relay-list
 * background pass reaches them, and the caller queues their kind 10002 so
 * the next ask is outbox-correct.
 */
export const replaceableGroups = (
  ctx: RoutingContext,
  pubkeys: readonly string[],
  served?: ReadonlyMap<string, readonly string[]>,
): { groups: RelayGroups; unroutable: readonly string[]; narrow: readonly string[] } => {
  const others = pubkeys.filter((pubkey) => pubkey !== ctx.pubkey);
  const outbox = usesOutbox(ctx);
  // Served first only where there is an outbox to be narrow inside.
  const narrow = new Set(
    outbox ? others.filter((pubkey) => (served?.get(pubkey)?.length ?? 0) > 0) : [],
  );
  const unroutable = new Set(
    outbox
      ? others.filter((pubkey) => !narrow.has(pubkey) && authorWrite(ctx, pubkey).length === 0)
      : [],
  );
  const routed = others.filter((pubkey) => !narrow.has(pubkey) && !unroutable.has(pubkey));

  const groups = new Map<string, Set<string>>();
  collect(groups, relayPlan({ kind: 'manyAuthors', authors: routed }, ctx).tiers[0]);
  for (const pubkey of narrow) {
    for (const url of clean(served!.get(pubkey)!)) {
      const set = groups.get(url) ?? new Set<string>();
      set.add(pubkey);
      groups.set(url, set);
    }
  }
  for (const url of myReadRelays(ctx)) {
    for (const pubkey of unroutable) {
      const set = groups.get(url) ?? new Set<string>();
      set.add(pubkey);
      groups.set(url, set);
    }
  }
  if (ctx.pubkey && pubkeys.includes(ctx.pubkey)) collect(groups, bootstrapTier(ctx));
  return { groups, unroutable: [...unroutable], narrow: [...narrow] };
};

/**
 * A kind 10002 can only be looked for where others' events might be.
 * The user's read set alone is not that: a personal relay nobody else
 * publishes their list to would strand every followee. Outbox mode asks
 * the read set ∪ discovery — the standard place strangers' metadata
 * lives; the other modes already read everything from discovery. The
 * user's own list rides the bootstrap tier.
 */
export const relayListGroups = (ctx: RoutingContext, pubkeys: readonly string[]): RelayGroups => {
  const groups = new Map<string, Set<string>>();
  const others = pubkeys.filter((pubkey) => pubkey !== ctx.pubkey);
  const urls = usesOutbox(ctx) ? [...myReadRelays(ctx), ...ctx.discovery] : ctx.discovery;
  for (const url of clean(urls)) groups.set(url, new Set(others));
  if (ctx.pubkey && pubkeys.includes(ctx.pubkey)) collect(groups, bootstrapTier(ctx));
  return groups;
};

import { describe, it, expect } from 'vitest';
import {
  relayPlan,
  flattenPlan,
  tierRelays,
  myReadRelays,
  myWriteRelays,
  relayListGroups,
  replaceableGroups,
  canonicalRelayUrl,
  DISCOVERABLE_KINDS,
  type RoutingContext,
  type RelayEntry,
} from '@/data/routing';
import type { RelayList } from '@/lib/outbox';

const DISCOVERY = ['wss://discovery.one/', 'wss://discovery.two/'];

const ctx = (over: Partial<RoutingContext> = {}): RoutingContext => ({
  mode: 'outbox',
  myRelays: [],
  discovery: DISCOVERY,
  authorRelays: new Map(),
  ...over,
});

const entry = (url: string, read = true, write = true): RelayEntry => ({ url, read, write });

const list = (write: string[], read: string[] = []): RelayList => ({ read, write });


const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const CAROL = 'c'.repeat(64);
const ME = 'e'.repeat(64);

describe('myReadRelays / myWriteRelays', () => {
  it('falls back to discovery until the user list is synced', () => {
    expect(myReadRelays(ctx())).toEqual(DISCOVERY);
    expect(myWriteRelays(ctx())).toEqual(DISCOVERY);
  });

  it('honours read/write markers independently', () => {
    const self = ctx({
      myRelays: [
        entry('wss://both/'),
        entry('wss://readonly/', true, false),
        entry('wss://writeonly/', false, true),
      ],
    });
    expect(myReadRelays(self)).toEqual(['wss://both/', 'wss://readonly/']);
    expect(myWriteRelays(self)).toEqual(['wss://both/', 'wss://writeonly/']);
  });

  it('falls back when the synced list has no relay of the needed direction', () => {
    const self = ctx({ myRelays: [entry('wss://writeonly/', false, true)] });
    expect(myReadRelays(self)).toEqual(DISCOVERY);
    expect(myWriteRelays(self)).toEqual(['wss://writeonly/']);
  });

  it('drops non-websocket urls from the user list', () => {
    const self = ctx({
      myRelays: [entry('https://evil.example/'), entry('wss://good/')],
    });
    expect(myReadRelays(self)).toEqual(['wss://good/']);
  });
});

describe('bootstrap', () => {
  it('is discovery-only on a cold start', () => {
    const plan = relayPlan({ kind: 'bootstrap', pubkey: ALICE }, ctx());
    expect(flattenPlan(plan)).toEqual(DISCOVERY);
  });

  it('adds our own write relays once synced, without duplicating discovery', () => {
    const plan = relayPlan(
      { kind: 'bootstrap', pubkey: ALICE },
      ctx({ myRelays: [entry('wss://mine/'), entry(DISCOVERY[0])] }),
    );
    expect(flattenPlan(plan)).toEqual(['wss://mine/', DISCOVERY[0], DISCOVERY[1]]);
  });

  it('asks every relay about the user themselves', () => {
    const plan = relayPlan({ kind: 'bootstrap', pubkey: ALICE }, ctx());
    for (const subjects of plan.tiers[0].groups.values()) {
      expect(subjects).toEqual([ALICE]);
    }
  });
});

describe('manyAuthors', () => {
  const authorRelays = new Map<string, RelayList>([
    [ALICE, list(['wss://shared/', 'wss://alice/'])],
    [BOB, list(['wss://shared/'])],
  ]);

  it('asks each relay only about the authors that declared it', () => {
    const plan = relayPlan({ kind: 'manyAuthors', authors: [ALICE, BOB] }, ctx({ authorRelays }));
    const groups = plan.tiers[0].groups;
    expect([...groups.get('wss://shared/')!].sort()).toEqual([ALICE, BOB].sort());
    expect(groups.get('wss://alice/')).toEqual([ALICE]);
  });

  it('excludes authors with no relay list rather than widening to a firehose', () => {
    const plan = relayPlan(
      { kind: 'manyAuthors', authors: [ALICE, BOB, CAROL] },
      ctx({ authorRelays }),
    );
    const everySubject = [...plan.tiers[0].groups.values()].flat();
    expect(everySubject).not.toContain(CAROL);
    expect(flattenPlan(plan)).not.toContain(DISCOVERY[0]);
  });

  it('orders relays by coverage so the widest is queried first', () => {
    const plan = relayPlan({ kind: 'manyAuthors', authors: [ALICE, BOB] }, ctx({ authorRelays }));
    expect(tierRelays(plan.tiers[0])[0]).toBe('wss://shared/');
  });

  it('produces no tiers when nobody has a relay list', () => {
    const plan = relayPlan({ kind: 'manyAuthors', authors: [CAROL] }, ctx());
    expect(plan.tiers).toEqual([]);
    expect(flattenPlan(plan)).toEqual([]);
  });

  it('never connects to a hostile url smuggled through a kind 10002', () => {
    const hostile = new Map<string, RelayList>([
      [ALICE, list(['javascript:alert(1)', 'http://plaintext/', 'wss://ok/'])],
    ]);
    const plan = relayPlan({ kind: 'manyAuthors', authors: [ALICE] }, ctx({ authorRelays: hostile }));
    expect(flattenPlan(plan)).toEqual(['wss://ok/']);
  });
});

describe('oneAuthor', () => {
  const authorRelays = new Map<string, RelayList>([[ALICE, list(['wss://alice/'])]]);

  it('tries the author’s own relays before ours', () => {
    const plan = relayPlan({ kind: 'oneAuthor', pubkey: ALICE }, ctx({ authorRelays }));
    expect(tierRelays(plan.tiers[0])).toEqual(['wss://alice/']);
    expect(tierRelays(plan.tiers[1])).toEqual(DISCOVERY);
  });

  it('uses the logged-in user’s write relays for their own notes', () => {
    const plan = relayPlan(
      { kind: 'oneAuthor', pubkey: ALICE },
      ctx({ pubkey: ALICE, myRelays: [entry('wss://mine/')], authorRelays }),
    );
    expect(tierRelays(plan.tiers[0])).toEqual(['wss://alice/', 'wss://mine/']);
  });

  it('merges hints into the author tier', () => {
    const plan = relayPlan(
      { kind: 'oneAuthor', pubkey: ALICE, hints: ['wss://hint/', 'not-a-relay'] },
      ctx({ authorRelays }),
    );
    expect(tierRelays(plan.tiers[0])).toEqual(['wss://alice/', 'wss://hint/']);
  });

  it('falls back to a single tier of our relays when the author is unknown', () => {
    const plan = relayPlan({ kind: 'oneAuthor', pubkey: CAROL }, ctx({ authorRelays }));
    expect(plan.tiers).toHaveLength(1);
    expect(tierRelays(plan.tiers[0])).toEqual(DISCOVERY);
  });
});

describe('resolveById', () => {
  const authorRelays = new Map<string, RelayList>([[ALICE, list(['wss://alice/'])]]);

  it('orders hints, then ours, then the author’s', () => {
    const plan = relayPlan(
      { kind: 'resolveById', id: 'note1', author: ALICE, hints: ['wss://hint/'] },
      ctx({ myRelays: [entry('wss://mine/')], authorRelays }),
    );
    expect(plan.tiers.map(tierRelays)).toEqual([
      ['wss://hint/'],
      ['wss://mine/'],
      ['wss://alice/'],
      DISCOVERY,
    ]);
  });

  it('falls back to discovery when no hints and no known author', () => {
    const plan = relayPlan({ kind: 'resolveById', id: 'note1' }, ctx());
    // no hints and my read relays fall back to discovery, so both tiers
    // name discovery — flattened once.
    expect(flattenPlan(plan)).toEqual(DISCOVERY);
  });

  it('asks every tier about the same event id', () => {
    const plan = relayPlan(
      { kind: 'resolveById', id: 'note1', author: ALICE, hints: ['wss://hint/'] },
      ctx({ authorRelays }),
    );
    for (const tier of plan.tiers) {
      for (const subjects of tier.groups.values()) expect(subjects).toEqual(['note1']);
    }
  });
});

describe('engagement', () => {
  const targets = [
    { id: 'note1', foundOn: ['wss://one/', 'wss://two/'] },
    { id: 'note2', foundOn: ['wss://two/'] },
  ];

  it('gives every relay in the union the full target set', () => {
    const plan = relayPlan({ kind: 'engagement', targets }, ctx());
    const groups = plan.tiers[0].groups;
    expect(groups.get('wss://one/')).toEqual(['note1', 'note2']);
    expect(groups.get('wss://two/')).toEqual(['note1', 'note2']);
  });

  it('does not reach for discovery or our own relays', () => {
    const plan = relayPlan({ kind: 'engagement', targets }, ctx({ myRelays: [entry('wss://mine/')] }));
    expect(flattenPlan(plan)).toEqual(['wss://one/', 'wss://two/']);
  });

  it('adds the root author’s inbox only when a thread is opened', () => {
    const authorRelays = new Map<string, RelayList>([
      [ALICE, list(['wss://alicewrite/'], ['wss://aliceinbox/'])],
    ]);
    const closed = relayPlan({ kind: 'engagement', targets }, ctx({ authorRelays }));
    expect(closed.tiers).toHaveLength(1);

    const opened = relayPlan(
      { kind: 'engagement', targets, rootAuthor: ALICE },
      ctx({ authorRelays }),
    );
    expect(tierRelays(opened.tiers[1])).toEqual(['wss://aliceinbox/']);
    expect(opened.tiers[1].groups.get('wss://aliceinbox/')).toEqual(['note1', 'note2']);
  });

  it('produces no tiers for notes with no known provenance', () => {
    const plan = relayPlan({ kind: 'engagement', targets: [{ id: 'note1', foundOn: [] }] }, ctx());
    expect(plan.tiers).toEqual([]);
  });
});

describe('publish', () => {
  const self = ctx({ myRelays: [entry('wss://mine/')] });

  it('sends discoverable kinds to our write relays and discovery', () => {
    for (const kind of DISCOVERABLE_KINDS) {
      const plan = relayPlan({ kind: 'publish', eventKind: kind }, self);
      expect(flattenPlan(plan)).toEqual(['wss://mine/', ...DISCOVERY]);
    }
  });

  it('keeps everything else on our write relays only', () => {
    for (const kind of [1, 7, 1111, 10000, 30000]) {
      const plan = relayPlan({ kind: 'publish', eventKind: kind }, self);
      expect(flattenPlan(plan)).toEqual(['wss://mine/']);
    }
  });

  it('delivers a tagged event to the parent audience too', () => {
    const lists = new Map([[ALICE, list(['wss://alice-out/'], ['wss://alice-in/'])]]);
    const world = ctx({
      myRelays: [entry('wss://mine/')],
      authorRelays: { get: (pubkey) => lists.get(pubkey) },
    });
    const parent = { foundOn: ['wss://circulated/', 'wss://mine/'], author: ALICE };
    const plan = relayPlan({ kind: 'publish', eventKind: 7, parent }, world);
    // deduped: the parent's foundOn overlapping our outbox collapses;
    // the author's inbox rides along; discovery stays out (kind 7).
    expect(flattenPlan(plan)).toEqual(['wss://mine/', 'wss://circulated/', 'wss://alice-in/']);
  });

  it('routes an engagement without a known parent audience like a plain publish', () => {
    const plan = relayPlan(
      { kind: 'publish', eventKind: 1, parent: { foundOn: [], author: BOB } },
      self,
    );
    expect(flattenPlan(plan)).toEqual(['wss://mine/']);
  });

  it('keeps private envelopes off discovery', () => {
    for (const kind of [1370, 1470, 30378, 124]) {
      const plan = relayPlan({ kind: 'publish', eventKind: kind }, self);
      expect(flattenPlan(plan)).toEqual(['wss://mine/']);
    }
  });

  it('does not broadcast an encrypted list to discovery', () => {
    // kind 10000 (mute list) carries encrypted content; the ciphertext is
    // safe but the publish timing is not.
    const plan = relayPlan({ kind: 'publish', eventKind: 10000 }, self);
    expect(flattenPlan(plan)).not.toContain(DISCOVERY[0]);
  });

  it('carries no per-relay narrowing', () => {
    const plan = relayPlan({ kind: 'publish', eventKind: 1 }, self);
    expect([...plan.tiers[0].groups.values()]).toEqual([[]]);
  });
});

describe('flattenPlan', () => {
  it('dedupes across tiers while preserving tier order', () => {
    const authorRelays = new Map<string, RelayList>([[ALICE, list(['wss://shared/'])]]);
    const plan = relayPlan(
      { kind: 'resolveById', id: 'note1', author: ALICE, hints: ['wss://shared/'] },
      ctx({ myRelays: [entry('wss://mine/')], authorRelays }),
    );
    expect(flattenPlan(plan)).toEqual(['wss://shared/', 'wss://mine/', ...DISCOVERY]);
  });
});

describe('one relay, one spelling', () => {
  it('normalises host case, default port and the empty path; keeps a path and a query', () => {
    expect(canonicalRelayUrl('wss://Relay.Example')).toBe('wss://relay.example/');
    expect(canonicalRelayUrl('wss://relay.example:443/')).toBe('wss://relay.example/');
    expect(canonicalRelayUrl('wss://relay.example/nostr')).toBe('wss://relay.example/nostr');
    expect(canonicalRelayUrl('wss://relay.example/?token=abc')).toBe('wss://relay.example/?token=abc');
    expect(canonicalRelayUrl('wss://relay.example:8443')).toBe('wss://relay.example:8443/');
  });

  it('never lets a non-websocket url become a connection', () => {
    for (const hostile of ['javascript:alert(1)', 'http://plaintext/', 'relay.example.com', 'wss://', ' file:///etc/passwd']) {
      expect(canonicalRelayUrl(hostile)).toBeUndefined();
    }
  });

  it('asks a relay once however many ways a follow spelled it', () => {
    const sloppy = new Map<string, RelayList>([
      [ALICE, list(['wss://Relay.example', 'wss://relay.example/', 'wss://relay.example:443/'])],
      [BOB, list(['wss://relay.example'])],
    ]);
    const plan = relayPlan({ kind: 'manyAuthors', authors: [ALICE, BOB] }, ctx({ authorRelays: { get: (p) => sloppy.get(p) } }));
    expect(flattenPlan(plan)).toEqual(['wss://relay.example/']);
    expect([...plan.tiers[0]!.groups.get('wss://relay.example/')!].sort()).toEqual([ALICE, BOB].sort());
  });
});

describe('replaceable lookups, served first', () => {
  const lists = new Map<string, RelayList>([
    [ALICE, list(['wss://a1/', 'wss://a2/', 'wss://a3/', 'wss://served/'])],
    [BOB, list(['wss://b1/'])],
  ]);
  const outbox = (over: Partial<RoutingContext> = {}): RoutingContext =>
    ctx({ myRelays: [entry('wss://mine/')], authorRelays: { get: (p) => lists.get(p) }, ...over });
  const served = new Map<string, readonly string[]>([[ALICE, ['wss://served/']]]);

  it('asks an author only where their notes were already found, and says so', () => {
    const { groups, unroutable, narrow } = replaceableGroups(outbox(), [ALICE, BOB], served);
    expect(narrow).toEqual([ALICE]);
    expect(unroutable).toEqual([]);
    expect([...groups.get('wss://served/')!]).toEqual([ALICE]);
    expect(groups.has('wss://a1/')).toBe(false);
    // An author with no notes seen yet is asked at their whole write list.
    expect([...groups.get('wss://b1/')!]).toEqual([BOB]);
  });

  it('falls back to the whole write list when told nothing about where they were served', () => {
    const { groups, narrow } = replaceableGroups(outbox(), [ALICE], new Map());
    expect(narrow).toEqual([]);
    expect([...groups.keys()]).toContain('wss://a1/');
  });

  it('is an outbox rule only — the other modes have one read set', () => {
    const { groups, narrow } = replaceableGroups(outbox({ mode: 'hybrid' }), [ALICE], served);
    expect(narrow).toEqual([]);
    expect([...groups.keys()]).toEqual(DISCOVERY);
  });
});

describe('network mode: hybrid', () => {
  const lists = new Map<string, RelayList>([[ALICE, list(['wss://alice/'])]]);
  const authorRelays = { get: (pubkey: string) => lists.get(pubkey) };
  const hybrid = (over: Partial<RoutingContext> = {}): RoutingContext =>
    ctx({ mode: 'hybrid', authorRelays, ...over });

  it('asks the configured list for everyone at once, never each author’s outbox', () => {
    const plan = relayPlan({ kind: 'manyAuthors', authors: [ALICE, BOB] }, hybrid());
    expect([...plan.tiers[0].groups.keys()]).toEqual(DISCOVERY);
    for (const authors of plan.tiers[0].groups.values()) expect(authors).toEqual([ALICE, BOB]);
  });

  it('reads a stranger’s events from the configured list only', () => {
    expect(flattenPlan(relayPlan({ kind: 'oneAuthor', pubkey: ALICE }, hybrid()))).toEqual(DISCOVERY);
    const plan = relayPlan({ kind: 'resolveById', id: 'note1', author: ALICE }, hybrid());
    expect(plan.tiers.map(tierRelays)).toEqual([DISCOVERY]);
  });

  it('keeps our own events on our write relays as well as the list', () => {
    const plan = relayPlan(
      { kind: 'oneAuthor', pubkey: ALICE },
      hybrid({ pubkey: ALICE, myRelays: [entry('wss://mine/')] }),
    );
    expect(tierRelays(plan.tiers[0])).toEqual(['wss://mine/', ...DISCOVERY]);
  });

  it('resolves an id on its hints first, then the list', () => {
    const plan = relayPlan({ kind: 'resolveById', id: 'note1', hints: ['wss://hint/'] }, hybrid());
    expect(plan.tiers.map(tierRelays)).toEqual([['wss://hint/'], DISCOVERY]);
  });

  it('sends every broadcast to the list plus our write relays, whatever the kind', () => {
    const world = hybrid({ myRelays: [entry('wss://mine/')] });
    const parent = { foundOn: ['wss://elsewhere/'], author: ALICE };
    for (const kind of [1, 7, 10000, 1370, 0, 10002]) {
      const plan = relayPlan({ kind: 'publish', eventKind: kind, parent }, world);
      expect(flattenPlan(plan)).toEqual(['wss://mine/', ...DISCOVERY]);
    }
  });

  it('looks up others’ kind 10002 on the list only', () => {
    const groups = relayListGroups(hybrid(), [ALICE]);
    expect([...groups.keys()]).toEqual(DISCOVERY);
    expect([...groups.get(DISCOVERY[0])!]).toEqual([ALICE]);
  });

  it('asks the list for others’ profiles without queueing anyone as unroutable', () => {
    const { groups, unroutable } = replaceableGroups(hybrid(), [ALICE, CAROL]);
    expect(unroutable).toEqual([]);
    expect([...groups.keys()]).toEqual(DISCOVERY);
    expect([...groups.get(DISCOVERY[0])!].sort()).toEqual([ALICE, CAROL].sort());
  });
});

describe('network mode: relays', () => {
  const relays = (over: Partial<RoutingContext> = {}): RoutingContext => ctx({ mode: 'relays', ...over });

  it('reads and writes through the list even with a synced NIP-65 list', () => {
    const world = relays({ myRelays: [entry('wss://mine/'), entry('wss://writeonly/', false, true)] });
    expect(myReadRelays(world)).toEqual(DISCOVERY);
    expect(myWriteRelays(world)).toEqual(DISCOVERY);
    expect(flattenPlan(relayPlan({ kind: 'bootstrap', pubkey: ALICE }, world))).toEqual(DISCOVERY);
  });

  it('publishes everything to the list, once', () => {
    const plan = relayPlan({ kind: 'publish', eventKind: 1 }, relays({ myRelays: [entry('wss://mine/')] }));
    expect(flattenPlan(plan)).toEqual(DISCOVERY);
  });

  it('routes our own notes through the list, not the NIP-65 write relays', () => {
    const world = relays({ pubkey: ALICE, myRelays: [entry('wss://mine/')] });
    expect(flattenPlan(relayPlan({ kind: 'oneAuthor', pubkey: ALICE }, world))).toEqual(DISCOVERY);
  });
});

describe('replaceableGroups / relayListGroups (outbox)', () => {
  const lists = new Map<string, RelayList>([[ALICE, list(['wss://alice/'])]]);
  const outbox = (over: Partial<RoutingContext> = {}): RoutingContext =>
    ctx({ myRelays: [entry('wss://mine/')], authorRelays: { get: (pubkey) => lists.get(pubkey) }, ...over });

  it('routes a known author to their outbox and reports the unknown one, asked on our read relays', () => {
    const { groups, unroutable } = replaceableGroups(outbox(), [ALICE, BOB]);
    expect(unroutable).toEqual([BOB]);
    expect([...groups.get('wss://alice/')!]).toEqual([ALICE]);
    expect([...groups.get('wss://mine/')!]).toEqual([BOB]);
  });

  it('puts our own pubkey on the bootstrap relays', () => {
    const { groups } = replaceableGroups(outbox({ pubkey: ME }), [ME, ALICE]);
    expect([...groups.get('wss://mine/')!]).toEqual([ME]);
    expect([...groups.get(DISCOVERY[0])!]).toEqual([ME]);
  });
});

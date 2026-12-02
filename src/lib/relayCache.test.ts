import { beforeEach, describe, expect, it } from 'vitest';
import type { NostrEvent } from '@nostrify/nostrify';
import { clearRelayCache, loadCachedRelayLists, rememberRelayLists } from './relayCache';

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const ME = 'e'.repeat(64);

const relayList = (pubkey: string, created_at: number, urls: string[]): NostrEvent => ({
  id: `${pubkey.slice(0, 62)}${created_at}`,
  pubkey,
  created_at,
  kind: 10002,
  tags: urls.map((url) => ['r', url, 'write']),
  content: '',
  sig: 'c'.repeat(128),
});

const other = (over: Partial<NostrEvent>): NostrEvent => ({
  id: 'f'.repeat(64),
  pubkey: BOB,
  created_at: 1,
  kind: 1,
  tags: [],
  content: '',
  sig: 'c'.repeat(128),
  ...over,
});

beforeEach(() => {
  localStorage.clear();
});

describe('relayCache', () => {
  it('round-trips a relay list as a kind-10002 event', () => {
    rememberRelayLists(ME, [relayList(ALICE, 100, ['wss://one/'])]);

    const loaded = loadCachedRelayLists(ME);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ pubkey: ALICE, created_at: 100, kind: 10002 });
    expect(loaded[0]?.tags).toEqual([['r', 'wss://one/', 'write']]);
  });

  it('keeps only the newest list per author — within a batch and across batches', () => {
    rememberRelayLists(ME, [
      relayList(ALICE, 100, ['wss://old/']),
      relayList(ALICE, 200, ['wss://new/']),
    ]);
    rememberRelayLists(ME, [relayList(ALICE, 150, ['wss://middle/'])]);

    const loaded = loadCachedRelayLists(ME);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.tags).toEqual([['r', 'wss://new/', 'write']]);
  });

  it('ignores non-relay-list events', () => {
    rememberRelayLists(ME, [other({ kind: 1 })]);
    expect(loadCachedRelayLists(ME)).toHaveLength(0);
  });

  it('isolates accounts: one identity never reads another\'s cache', () => {
    rememberRelayLists(ME, [relayList(ALICE, 100, ['wss://one/'])]);

    expect(loadCachedRelayLists('f'.repeat(64))).toHaveLength(0);
    expect(loadCachedRelayLists(ME)).toHaveLength(1);
  });

  it('caps the cache and drops the oldest authors', () => {
    for (let i = 0; i < 5; i += 1) {
      rememberRelayLists(ME, [relayList(`${ALICE.slice(0, 63)}${i}`, 100 + i, ['wss://one/'])], 3);
    }

    const loaded = loadCachedRelayLists(ME);
    expect(loaded).toHaveLength(3);
    // The two oldest created_at entries left; the newest stayed.
    expect(loaded.map((e) => e.created_at)).toEqual([102, 103, 104]);
  });

  it('clears one account without touching another', () => {
    const OTHER = 'f'.repeat(64);
    rememberRelayLists(ME, [relayList(ALICE, 100, ['wss://one/'])]);
    rememberRelayLists(OTHER, [relayList(BOB, 100, ['wss://two/'])]);

    clearRelayCache(ME);

    expect(loadCachedRelayLists(ME)).toHaveLength(0);
    expect(loadCachedRelayLists(OTHER)).toHaveLength(1);
  });

  it('treats a corrupt cache as a miss and rebuilds from empty', () => {
    localStorage.setItem('nostr:author-relays', 'not json at all');

    expect(loadCachedRelayLists(ME)).toHaveLength(0);

    rememberRelayLists(ME, [relayList(ALICE, 100, ['wss://one/'])]);
    expect(loadCachedRelayLists(ME)).toHaveLength(1);
  });
});

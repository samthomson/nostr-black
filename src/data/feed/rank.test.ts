import { describe, expect, it } from 'vitest';
import type { NostrEvent } from '@nostrify/nostrify';
import { rankRelays, yieldOf } from './rank';

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const CAROL = 'c'.repeat(64);

let seq = 0;
const event = (created_at: number): NostrEvent => ({
  id: `${(seq += 1)}`.padStart(64, '0'),
  pubkey: ALICE,
  created_at,
  kind: 1,
  tags: [],
  content: '',
  sig: 'c'.repeat(128),
});

const urls = (ranked: Map<string, string[]>): string[] => [...ranked.keys()];

describe('yieldOf', () => {
  it('records, per relay, the newest event it served', () => {
    const a = event(100);
    const b = event(300);
    const c = event(200);
    const provenance = new Map<string, readonly string[]>([
      [a.id, ['wss://a/']],
      [b.id, ['wss://a/']],
      [c.id, ['wss://a/', 'wss://b/']],
    ]);

    const newest = yieldOf([a, b, c], (e) => provenance.get(e.id) ?? []);

    expect(newest.get('wss://a/')).toBe(300);
    expect(newest.get('wss://b/')).toBe(200);
    expect(newest.has('wss://c/')).toBe(false);
  });
});

describe('rankRelays', () => {
  const groups = new Map<string, readonly string[]>([
    ['wss://big/', [ALICE, BOB, CAROL]],
    ['wss://mid/', [ALICE, BOB]],
    ['wss://small/', [ALICE]],
  ]);

  it('asks the relay that served the feed most recently first, however small it is', () => {
    const served = new Map([['wss://small/', 900], ['wss://big/', 100]]);
    expect(urls(rankRelays(groups, served, new Set()))).toEqual([
      'wss://small/',
      'wss://big/',
      'wss://mid/',
    ]);
  });

  it('breaks a recency tie on coverage, so a stale cache still asks the widest relay first', () => {
    const served = new Map([['wss://small/', 500], ['wss://big/', 500]]);
    expect(urls(rankRelays(groups, served, new Set()))).toEqual(['wss://big/', 'wss://small/', 'wss://mid/']);
  });

  it('ranks relays never asked ahead of ones that answered empty, coverage deciding each group', () => {
    const probed = new Set(['wss://big/', 'wss://small/']);
    // 'mid' was never asked, so it goes first on its own; then the probed-and-empty, most authors first.
    expect(urls(rankRelays(groups, new Map(), probed))).toEqual(['wss://mid/', 'wss://big/', 'wss://small/']);
  });

  it('breaks ties on coverage, then url, so the order is stable', () => {
    const tie = new Map<string, readonly string[]>([
      ['wss://z/', [ALICE]],
      ['wss://a/', [ALICE]],
      ['wss://m/', [ALICE, BOB]],
    ]);
    const ranked = rankRelays(tie, new Map(), new Set());
    expect(urls(ranked)).toEqual(['wss://m/', 'wss://a/', 'wss://z/']);
    expect(urls(rankRelays(ranked, new Map(), new Set()))).toEqual(urls(ranked));
  });

  it('copies each relay’s authors through untouched', () => {
    expect(rankRelays(groups, new Map(), new Set()).get('wss://mid/')).toEqual([ALICE, BOB]);
  });
});

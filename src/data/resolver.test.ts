import { describe, expect, it } from 'vitest';
import type { NostrEvent } from '@nostrify/nostrify';
import { createStore, type EventStore } from './store';
import { startResolver } from './resolver';
import type { Lane, Scheduler, Want } from './scheduler';

const BOB = 'b'.repeat(64);
const CAROL = 'c'.repeat(64);

const event = (over: Partial<NostrEvent> = {}): NostrEvent => ({
  id: 'a'.repeat(64),
  pubkey: BOB,
  created_at: 1000,
  kind: 1,
  tags: [],
  content: '',
  sig: 'c'.repeat(128),
  ...over,
});

/** The resolver must only ever enqueue — it never touches the network. */
const harness = () => {
  const target: EventStore = createStore();
  const enqueued: { want: Want; lane: Lane }[] = [];
  const sched = {
    want: (want: Want, lane: Lane) => enqueued.push({ want, lane }),
    promote: () => undefined,
    drop: () => undefined,
    reroute: () => undefined,
    flush: async () => undefined,
    invalidate: () => undefined,
    reset: () => undefined,
  } as unknown as Scheduler;
  const stop = startResolver(target, sched);
  return { target, enqueued, stop };
};

describe('resolver', () => {
  it('prefetches the author profile of an ingested note', () => {
    const { target, enqueued, stop } = harness();
    target.ingest([event({ id: '1'.repeat(64), content: 'hello' })], 'wss://a/');

    const profiles = enqueued.flatMap((w) => (w.want.type === 'profile' ? [w.want.pubkey] : []));
    expect(profiles).toEqual([BOB]);
    stop();
  });

  it('never asks for engagement on ingest — the sealed page owns counts', () => {
    // Engagement results (replies, reposts) are notes too; wanting counts
    // for every ingested note re-enqueues for them and crawls the reply
    // graph without end. Counts belong to the page's hydration batch and
    // to visible notes (useEngagementFeed).
    const { target, enqueued, stop } = harness();
    target.ingest([
      event({ id: '1'.repeat(64) }),
      event({ kind: 6, id: '2'.repeat(64), pubkey: CAROL }),
    ], 'wss://a/');

    expect(enqueued.filter((w) => w.want.type === 'engagement')).toHaveLength(0);
    stop();
  });

  it('skips the author profile of reactions and zaps — the dialog fetches its own', () => {
    const { target, enqueued, stop } = harness();
    target.ingest([event({
      kind: 7,
      id: '3'.repeat(64),
      pubkey: CAROL,
      tags: [['p', BOB]],
      content: '+',
    })], 'wss://a/');

    const profiles = enqueued.flatMap((w) => (w.want.type === 'profile' ? [w.want.pubkey] : []));
    // The reacted note's author (p tag) is wanted; the reactor is not.
    expect(profiles).toContain(BOB);
    expect(profiles).not.toContain(CAROL);
    stop();
  });
});

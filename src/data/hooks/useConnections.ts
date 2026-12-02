import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { getPublicKey } from 'nostr-tools';
import { store } from '@/data/store';
import { loadCachedAliases, rememberAliases } from '@/lib/aliasCache';
import { KIND_CONNECTION, aliasOf, connAddrOf, derivedIdentityIdOf, type ConnectionRecord } from '@/lib/feedEncryption';
import { sessionCache, type SessionCache } from '@/lib/sessionCache';
import { tryOpenConnection } from '@/lib/feedEncryptionRead';
import { isPending, useEntity } from './useEntity';
import { useRelevantIngest } from './useRelevantIngest';
import { useSessionKey } from './useSessionKey';
import type { NostrEvent } from '@nostrify/nostrify';

const EMPTY_RECORDS: ConnectionRecord[] = [];

const latestByPeer = (
  sk: Uint8Array,
  opened: Map<string, ConnectionRecord>,
): ConnectionRecord[] => {
  const byPeer = new Map<string, ConnectionRecord>();
  for (const event of store.queryByKind(KIND_CONNECTION)) {
    // One unwrap per event per session key — the snapshot reruns on every
    // relevant ingest, and decryption is real math per record.
    let record = opened.get(event.id);
    if (record === undefined) {
      record = tryOpenConnection(sk, event);
      if (record) opened.set(event.id, record);
    }
    if (!record) continue;
    const existing = byPeer.get(record.peer);
    if (!existing || record.event.created_at > existing.event.created_at) {
      byPeer.set(record.peer, record);
    }
  }
  return [...byPeer.values()].sort((a, b) => b.event.created_at - a.event.created_at);
};

const sameRecords = (a: readonly ConnectionRecord[], b: readonly ConnectionRecord[]): boolean =>
  a.length === b.length && a.every((record, i) => record.event.id === b[i].event.id);

export interface Connections {
  records: readonly ConnectionRecord[];
  connected: readonly ConnectionRecord[];
  outgoing: readonly ConnectionRecord[];
  incoming: readonly ConnectionRecord[];
  pending: boolean;
  aliases: readonly string[];
}

export const useConnections = (offerPeer?: string): Connections => {
  const sk = useSessionKey();
  const me = sk ? getPublicKey(sk) : undefined;
  const derivedIdentityId = sk ? derivedIdentityIdOf(sk) : undefined;
  const offerD = sk && offerPeer ? connAddrOf(sk, offerPeer) : undefined;

  const graph = useEntity(
    derivedIdentityId ? { type: 'connections', derivedIdentityId } : undefined,
    'interactive',
  );
  const offer = useEntity(
    offerD && offerPeer ? { type: 'connectionOffer', d: offerD, offerer: offerPeer } : undefined,
    'interactive',
  );

  // Opened records cached per event id, reset per session key — the same
  // scheme usePrivateFeed uses for notes and replies.
  const decryptCache = useRef<SessionCache<Map<string, ConnectionRecord>>>({ sk: '', data: new Map() });
  const cache = useRef<ConnectionRecord[]>([]);

  const isRelevant = useCallback(
    (events: readonly NostrEvent[]) => events.some((e) => e.kind === KIND_CONNECTION),
    [],
  );
  const subscribe = useRelevantIngest(isRelevant);

  const snapshot = useCallback((): ConnectionRecord[] => {
    if (!sk) return EMPTY_RECORDS;
    const opened = sessionCache(decryptCache, sk, () => new Map<string, ConnectionRecord>());
    const next = latestByPeer(sk, opened);
    if (sameRecords(cache.current, next)) return cache.current;
    cache.current = next;
    return next;
  }, [sk]);

  const records = useSyncExternalStore(subscribe, snapshot, snapshot);
  const connected = useMemo(() => records.filter((r) => r.state === 'connected'), [records]);
  const outgoing = useMemo(
    () => records.filter((r) => r.state === 'request' && r.payload.sigs.some((s) => s.pk === me)),
    [records, me],
  );
  const incoming = useMemo(
    () => records.filter((r) => r.state === 'request' && !r.payload.sigs.some((s) => s.pk === me)),
    [records, me],
  );
  // Every relationship we have ever had, closed included: connection
  // records are durable, and conversation membership is fixed at note
  // creation — a note's chunks stay discoverable (and revisable) even
  // after the author and a recipient disconnect.
  //
  // The device-local alias cache widens this set before the connections
  // fetch lands, so the private feed's first `#f` query after a reload
  // skips the connections round-trip. Aliases only — opaque strings, no
  // peer graph — and a stale alias is inert: relays answer nothing for a
  // relationship that is gone, and the live fetch re-widens the set.
  const cachedAliases = useMemo(() => (me ? loadCachedAliases(me) : []), [me]);
  const aliases = useMemo(() => {
    if (!sk) return [];
    return [...new Set([...records.map((r) => aliasOf(sk, r.peer)), ...cachedAliases])];
  }, [sk, records, cachedAliases]);

  // Persist once the live records are in — never the empty pre-fetch
  // state, which would erase coverage the cache once had.
  useEffect(() => {
    if (!sk || !me || records.length === 0) return;
    rememberAliases(me, records.map((r) => aliasOf(sk, r.peer)));
  }, [sk, me, records]);

  return {
    records,
    connected,
    outgoing,
    incoming,
    pending: !!sk && (isPending(graph) || (!!offerD && isPending(offer))),
    aliases,
  };
};

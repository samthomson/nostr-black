import type { NostrEvent } from '@nostrify/nostrify';

/**
 * Device-local cache of other people's NIP-65 relay lists, keyed per
 * account.
 *
 * A reload otherwise re-walks the whole bootstrap ladder before the feed
 * can fan out: own relay list, own follows, every follow's relay list.
 * These facts change rarely, so they are cached and restored into the
 * store at boot — routing works immediately, and the background refresh
 * (the relayList wants still re-ask after reload) replaces anything that
 * changed while away. A changed list costs one poll cycle of staleness,
 * never a wrong verdict.
 *
 * Same sensitivity class as the follows list already persisted in
 * user-state: public social-graph metadata, plaintext, never leaves the
 * device, scoped per account so switching identities never routes one
 * account through another's cache. Own list is excluded — it lives in
 * user-state's relayMetadata and gates the self-routed wants.
 */

const KEY = 'nostr:author-relays';
const CAP = 2000;

/** Only the fields a kind 10002 carries — stored verbatim so the store's
 * replaceable conflict rule (created_at, then lower id) reconciles the
 * cached copy with the live one on ingest. */
type CachedList = Pick<NostrEvent, 'id' | 'pubkey' | 'created_at' | 'tags' | 'content' | 'sig'> & {
  kind: 10002;
};

type Stored = Partial<Record<string, CachedList[]>>;

const read = (): Stored => {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
    return parsed as Stored;
  } catch {
    // A corrupt cache is a cache miss, not a failure of the app: drop the
    // entry so the next write rebuilds it from live fetches.
    localStorage.removeItem(KEY);
    return {};
  }
};

const write = (stored: Stored): void => {
  try {
    localStorage.setItem(KEY, JSON.stringify(stored));
  } catch (error) {
    // A full or unavailable localStorage must never take the ingest path
    // down with it: the cache is an accelerator, not a source of truth,
    // so the write is dropped and the failure surfaced — the same shape
    // every other guarded writer in the repo uses.
    console.error('[relayCache] write failed, dropping:', error);
  }
};

/** Every cached kind 10002 for this account, oldest first. */
export const loadCachedRelayLists = (account: string): NostrEvent[] =>
  (read()[account] ?? []).map((cached) => ({ ...cached, kind: 10002 as const }));

/**
 * Remember a batch of live kind 10002s — one read, one sort, one write
 * for the whole ingest batch, never a full-cache rewrite per event. The
 * newest list per author wins; the cache holds the newest `cap` authors.
 * `cap` is a test seam; production always uses the default.
 */
export const rememberRelayLists = (
  account: string,
  events: readonly NostrEvent[],
  cap: number = CAP,
): void => {
  const newest = new Map<string, NostrEvent & { kind: 10002 }>();
  for (const event of events) {
    if (event.kind !== 10002) continue;
    // Constructed with the narrowed kind rather than cast: the guard
    // above proved it, and this stays checked if NostrEvent moves.
    const relayList: NostrEvent & { kind: 10002 } = { ...event, kind: 10002 };
    const prior = newest.get(event.pubkey);
    if (!prior || relayList.created_at > prior.created_at) {
      newest.set(event.pubkey, relayList);
    }
  }
  if (newest.size === 0) return;
  const stored = read();
  const list = [...(stored[account] ?? [])];
  // The incoming batch only wins where it is actually newer — a cached
  // list refreshed moments ago beats a stale relay's copy.
  for (const incoming of newest.values()) {
    const at = list.findIndex((cached) => cached.pubkey === incoming.pubkey);
    if (at === -1) list.push(incoming);
    else if (incoming.created_at > list[at].created_at) list[at] = incoming;
  }
  list.sort((a, b) => a.created_at - b.created_at);
  stored[account] = list.slice(-cap);
  write(stored);
};

/** Forget this account's cache — account removal, logout hygiene. */
export const clearRelayCache = (account: string): void => {
  const stored = read();
  if (!(account in stored)) return;
  delete stored[account];
  write(stored);
};

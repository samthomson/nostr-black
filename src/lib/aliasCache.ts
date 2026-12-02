/**
 * Device-local cache of connection aliases, keyed per account.
 *
 * The private feed's first query runs `#f` over the aliases of every
 * conversation relationship. Live aliases need the connections round-trip
 * (fetch kind 30378, decrypt every record); the cache lets that query
 * start immediately after a reload, and the live connections fetch joins
 * peer routing when it lands. A stale alias is inert: the relays answer
 * nothing for a relationship that no longer exists, and a newly-connected
 * peer's notes appear when the live fetch widens the alias set.
 *
 * Aliases only — opaque strings derived from the session key and the
 * peer. The peer graph itself never lands here; without the session key
 * the aliases are meaningless, and it never leaves the keystore.
 */

const KEY = 'nostr:connection-aliases';
const CAP = 500;

type Stored = Partial<Record<string, readonly string[]>>;

const read = (): Stored => {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
    return parsed as Stored;
  } catch {
    // Corrupt cache = cache miss: drop it, the next live fetch rebuilds it.
    localStorage.removeItem(KEY);
    return {};
  }
};

const write = (stored: Stored): void => {
  try {
    localStorage.setItem(KEY, JSON.stringify(stored));
  } catch (error) {
    // Full or unavailable localStorage must not break the connections
    // path: the cache only widens the first private query, so the write
    // is dropped and the failure surfaced.
    console.error('[aliasCache] write failed, dropping:', error);
  }
};

/** Cached aliases for this account, in no particular order. */
export const loadCachedAliases = (account: string): readonly string[] => read()[account] ?? [];

/**
 * Merge the live alias set into the cache. Merging (not replacing) keeps
 * aliases for relationships whose records are still in flight, so the
 * first query after a reload never loses coverage the cache once had.
 * Capped: a relationship history beyond `cap` aliases stops being cached.
 * `cap` is a test seam; production always uses the default.
 */
export const rememberAliases = (
  account: string,
  aliases: readonly string[],
  cap: number = CAP,
): void => {
  if (aliases.length === 0) return;
  const stored = read();
  const merged = [...new Set([...(stored[account] ?? []), ...aliases])].slice(-cap);
  stored[account] = merged;
  write(stored);
};

/** Forget this account's aliases — account removal, logout hygiene. */
export const clearAliasCache = (account: string): void => {
  const stored = read();
  if (!(account in stored)) return;
  delete stored[account];
  write(stored);
};

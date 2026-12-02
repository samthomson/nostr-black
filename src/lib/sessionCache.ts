import { bytesToHex } from '@noble/hashes/utils.js';

/** Contents of a session-keyed decrypt cache. */
export interface SessionCache<T> {
  sk: string;
  data: T;
}

/**
 * A decrypt cache keyed by session key: whichever identity's key is
 * active owns the entries, and a key swap drops them — one identity
 * must never open another's envelopes. Returns the current payload,
 * reset to `empty()` when the key changed since the last call.
 */
export const sessionCache = <T>(
  cache: { current: SessionCache<T> },
  sk: Uint8Array,
  empty: () => T,
): T => {
  const sessionKey = bytesToHex(sk);
  if (cache.current.sk !== sessionKey) {
    cache.current = { sk: sessionKey, data: empty() };
  }
  return cache.current.data;
};

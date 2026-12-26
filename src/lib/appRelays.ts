/**
 * Discovery relays — hardcoded defaults for `config.discoveryRelays` (the
 * configured relay list). User relays are NEVER hardcoded: they are fetched
 * from the user's NIP-65 kind 10002 after login. In outbox mode the list is
 * queried ONLY to find the user's own kind 10002 / kind 3 — never for feed
 * content; in hybrid and set-relays mode it is the read set for everything
 * that is not our own. Editable in settings.
 */
export const DEFAULT_DISCOVERY_RELAYS = [
  'wss://relay.nostr.black/',
  'wss://relay.samt.st/',
  'wss://relay.primal.net/',
  'wss://relay.ditto.pub/',
];

/** Blossom upload servers — the fallback when the user's kind 10006
 * server list hasn't synced or declares none. The user's own servers are
 * fetched from their 10006 after login; this is only the floor. */
export const DEFAULT_BLOSSOM_SERVERS = ['https://blossom.nostr.black/'];

/**
 * The canonical form of a relay url typed by a user: parsed and serialised
 * by the URL parser (lowercases scheme and host, drops the default port,
 * pins the origin path to exactly one slash), no query or fragment.
 * Returns undefined for anything that is not a bare ws(s) url — double
 * protocols, empty hosts, http links, pasted junk.
 */
export const normalizeRelayUrl = (input: string): string | undefined => {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return undefined;
  if (!url.hostname) return undefined;
  // A pasted `wss://wss://relay/` parses as host "wss" with a `//…` path —
  // no relay lives on a double-slash path.
  if (url.pathname.startsWith('//')) return undefined;
  if (url.search || url.hash) return undefined;
  if (url.pathname === '') url.pathname = '/';
  return url.toString();
};

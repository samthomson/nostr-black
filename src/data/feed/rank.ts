import type { NostrEvent } from '@nostrify/nostrify';

/**
 * Which relays a feed asks first.
 *
 * An author's NIP-65 list says where they *might* publish; the store's
 * provenance says which relays have actually served this feed, and how
 * recently. The relay that served the feed's newest event is asked first:
 * for a feed, being fresh matters more than being big. A relay that served
 * nothing is asked after every relay that served something, whatever its
 * author count — most declared write relays never carry a post, and a
 * circuit spent on one is a circuit the feed did not get. Author coverage
 * orders whatever is left.
 *
 * Pure. See `docs/data-layer.md` § Outbox waves.
 */

/** relay url → the `created_at` of the newest event of this feed it served. */
export type RelayYield = ReadonlyMap<string, number>;

/** Per relay, the newest of `events` it served. */
export const yieldOf = (
  events: readonly NostrEvent[],
  foundOnOf: (event: NostrEvent) => readonly string[],
): RelayYield => {
  const newest = new Map<string, number>();
  for (const event of events) {
    for (const url of new Set(foundOnOf(event))) {
      newest.set(url, Math.max(newest.get(url) ?? 0, event.created_at));
    }
  }
  return newest;
};

/** Proven first, never-asked next, asked-and-empty last. */
const bucketOf = (url: string, served: RelayYield, probed: ReadonlySet<string>): number => {
  if ((served.get(url) ?? 0) > 0) return 0;
  return probed.has(url) ? 2 : 1;
};

/**
 * Order a relay → authors plan for asking: proven relays by how recently
 * they served the feed, then by author coverage; then relays never asked,
 * by coverage; then relays that were asked and served nothing — last, so a
 * popular-but-empty outbox never takes a slot from a relay that might still
 * carry something.
 */
export const rankRelays = (
  groups: ReadonlyMap<string, readonly string[]>,
  served: RelayYield,
  probed: ReadonlySet<string>,
): Map<string, string[]> =>
  new Map(
    [...groups.entries()]
      .map(([url, authors]) => ({ url, authors: [...authors] }))
      .sort(
        (a, b) =>
          bucketOf(a.url, served, probed) - bucketOf(b.url, served, probed) ||
          (served.get(b.url) ?? 0) - (served.get(a.url) ?? 0) ||
          b.authors.length - a.authors.length ||
          a.url.localeCompare(b.url),
      )
      .map(({ url, authors }) => [url, authors]),
  );

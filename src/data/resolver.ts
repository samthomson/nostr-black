import { store, type EventStore } from './store';
import { scheduler, type Scheduler } from './scheduler';
import { extractWants } from './extract';

/**
 * Wires ingest to dependency prefetch.
 *
 * Every new event enqueues what it implies — the author's profile, reply
 * parents, quotes, mentions — at `prefetch`. The UI never walks tags to
 * decide what to fetch.
 *
 * Two costs stay out of this loop on purpose:
 *
 * - **Engagement is the page's batch, not per note.** The notes on screen
 *   declare their own engagement want (useEngagementFeed), and the
 *   scheduler merges them into one `#e` filter per relay. Asking here for
 *   every ingested note makes the engagement results — replies, reposts —
 *   re-enter this loop and crawl the reply graph without end.
 * - **Reactions and zaps do not prefetch their author.** A reactor's name
 *   renders only when the engagement dialog opens, and that dialog
 *   fetches its own profiles. Prefetching one profile per reactor turned
 *   a busy page into thousands of profile wants.
 */
/** Kinds whose author is never rendered until the user asks for them:
 * reactions (7) and zap receipts (9735). */
const AUTHORLESS_KINDS = [7, 9735];

export const startResolver = (
  target: EventStore = store,
  sched: Scheduler = scheduler,
): (() => void) =>
  target.watch({
    onIngest: (_keys, events) => {
      for (const event of events) {
        const authorless = AUTHORLESS_KINDS.includes(event.kind);
        for (const want of extractWants(event)) {
          if (authorless && want.type === 'profile' && want.pubkey === event.pubkey) continue;
          sched.want(want, 'prefetch');
        }
      }
    },
    onClear: () => undefined,
  });

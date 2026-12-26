import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { NostrEvent } from '@nostrify/nostrify';
import { ArrowUp } from 'lucide-react';
import { Note } from '@/components/Note';
import { Card, CardContent } from '@/components/ui/card';
import { Loading } from '@/components/Loading';
import { useFeed } from '@/data/hooks/useFeed';
import { useProvenance } from '@/data/hooks/useProvenance';
import { useVisibility } from '@/data/hooks/useVisibility';
import { useColumns } from '@/components/columns/columnsState';

/**
 * The feed: your follows' notes as pages of time, newest first.
 *
 * A page's order never changes, but it keeps filling in: a relay that
 * answers after the page is on screen has its notes slot in by time.
 * Above the viewport that only makes the page taller — the first visible
 * note is pinned where it was, so the reader's eyes never move. Notes
 * newer than the top are buffered behind a control rather than spliced
 * in around you, and accepting them keeps the note you were reading
 * exactly where it was.
 *
 * While note panes are open the feed is backdrop — dimmed, click-to-close
 * — so its list is FROZEN at exactly what was on screen when the pane
 * opened. Live churn (notes filling in) would otherwise pull the anchored
 * note out from under its pin.
 */
export const Feed = () => {
  const {
    notes, pending, loading, exhausted, isLoading, noFollows, followsNotFound,
    loadMore, acceptPending,
  } = useFeed();
  const stack = useColumns();
  const active = !!stack && stack.columns.length > 0;
  const [frozen, setFrozen] = useState<readonly NostrEvent[] | null>(null);
  if (active && frozen === null) setFrozen(notes);
  if (!active && frozen !== null) setFrozen(null);
  const shown = frozen ?? notes;
  const list = useRef<HTMLDivElement>(null);
  /** The first note reaching below the top edge, and where it sat at the last commit. */
  const anchor = useRef<{ id: string; top: number } | null>(null);

  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const held = anchor.current;
    // Mid-feed, whatever was inserted above is cancelled out by scrolling
    // by exactly the distance the pinned note moved. At the very top there
    // is no position to keep: new notes are what the reader came for.
    if (held && window.scrollY > 48) {
      const pinned = node.querySelector<HTMLElement>(`[data-note-id="${held.id}"]`);
      if (pinned) {
        const moved = pinned.getBoundingClientRect().top - held.top;
        if (moved !== 0) window.scrollBy(0, moved);
      }
    }
    const first = [...node.querySelectorAll<HTMLElement>('[data-note-id]')]
      .find((note) => note.getBoundingClientRect().bottom > 0);
    anchor.current = first
      ? { id: first.dataset.noteId!, top: first.getBoundingClientRect().top }
      : null;
  }, [shown]);

  // At the top there is no reading position to preserve — hold-back is
  // only for notes that would jump the viewport while you are mid-feed.
  useEffect(() => {
    if (pending.length === 0) return;
    const maybe = () => {
      if (window.scrollY <= 48) acceptPending();
    };
    maybe();
    window.addEventListener('scroll', maybe, { passive: true });
    return () => window.removeEventListener('scroll', maybe);
  }, [pending.length, acceptPending]);

  const accept = useCallback(() => acceptPending(), [acceptPending]);

  const emptyCard = (text: string) => (
    <Card className="border-dashed">
      <CardContent className="px-8 py-12 text-center">
        <p className="text-muted-foreground mx-auto max-w-sm">{text}</p>
      </CardContent>
    </Card>
  );

  return (
    <div className="space-y-3">
      {!active && pending.length > 0 && (
        <NewNotes count={pending.length} onAccept={accept} />
      )}

      {!isLoading && shown.length > 0 && (
        <p className="px-1 text-xs text-muted-foreground">{shown.length} notes</p>
      )}
      {isLoading && shown.length === 0 && <Loading text="loading notes" />}

      <div ref={list} className="space-y-3">
        {shown.map((event) => (
          <FeedNote key={event.id} event={event} />
        ))}
      </div>

      {!active && shown.length > 0 && !exhausted && (
        <button
          type="button"
          onClick={loadMore}
          disabled={loading}
          className="w-full rounded-sm border px-3 py-2 text-xs font-medium text-muted-foreground hover:bg-accent disabled:opacity-40"
        >
          {loading ? 'loading…' : 'load older notes'}
        </button>
      )}
      {!active && shown.length > 0 && exhausted && (
        <p className="px-1 py-2 text-center text-xs text-muted-foreground">
          nothing older on their relays
        </p>
      )}

      {/* Verdicts only when there's nothing to show — a transient empty
          refetch must never wipe a feed that's on screen. */}
      {!isLoading && notes.length === 0 && noFollows &&
        emptyCard('not following anyone yet')}
      {!isLoading && notes.length === 0 && followsNotFound &&
        emptyCard("couldn't find your follow list — it may not be on your relays")}
      {!isLoading && notes.length === 0 && !noFollows && !followsNotFound &&
        emptyCard('no notes found from the people you follow')}
    </div>
  );
};

/** One note, with the provenance the store recorded when it arrived.
 * Memoized on the event identity — a feed re-render (new page, pending
 * churn) re-renders only notes that are actually new. */
const FeedNote = memo(function FeedNote({ event }: { event: NostrEvent }) {
  const { foundOn, route } = useProvenance(event.id);
  const visible = useVisibility(event);
  return (
    <div ref={visible} data-note-id={event.id}>
      <Note event={event} foundOn={foundOn} route={route} />
    </div>
  );
});

const NewNotes = ({ count, onAccept }: { count: number; onAccept: () => void }) => (
  <button
    type="button"
    onClick={onAccept}
    className="sticky top-0 z-20 flex w-full items-center justify-center gap-1.5 rounded-sm border bg-background/95 px-3 py-2 text-xs font-medium backdrop-blur hover:bg-accent"
  >
    <ArrowUp className="size-3.5" />
    show {count} new {count === 1 ? 'note' : 'notes'}
  </button>
);

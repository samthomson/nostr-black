import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { nowSec } from '@/lib/timestamp';
import { Link, useNavigate } from 'react-router-dom';
import { finalizeEvent, getPublicKey, nip10 } from 'nostr-tools';
import { ChevronDown, CornerDownRight, Heart, Info, Loader2, MessageCircle, Pencil, Repeat, Trash2 } from 'lucide-react';
import type { NostrEvent } from '@nostrify/nostrify';
import type { Rumor } from '@/lib/feedEncryption';
import { useProfile } from '@/data/hooks/useProfile';
import { useProvenance } from '@/data/hooks/useProvenance';
import { useEvent } from '@/data/hooks/useEvent';
import { useAppContext } from '@/hooks/useAppContext';
import { Card, CardContent } from '@/components/ui/card';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { EventInfoDialog, RelayDebugRows } from '@/components/EventInfoDialog';
import { Button } from '@/components/ui/button';
import { Dialog, SmoothDialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Chip, RelayPill, RoutePill } from '@/components/Pills';
import { EngagementCount, countNumberClass } from '@/components/EngagementDialog';
import { useEngagementFeed } from '@/data/hooks/useEngagementFeed';
import { Loading } from '@/components/Loading';
import { Composer } from '@/components/Composer';
import { ProfileAvatar } from '@/components/ProfileAvatar';
import { Lightbox, LightboxTrigger } from '@/components/Lightbox';
import { ProfileHoverCard } from '@/components/ProfileHoverCard';
import { useColumns } from '@/components/columns/columnsState';
import { useAsset } from '@/hooks/useAsset';
import { profileHref, eventHref, npubOf, formatTimestamp } from '@/lib/format';
import { cn } from '@/lib/utils';
import { PIN_OFFSET } from '@/lib/anchorSpacer';
import { clientTagOf } from '@/lib/clientTag';
import { useBroadcastFlow, type PendingBroadcast } from '@/hooks/useBroadcastFlow';
import { useSessionKey } from '@/data/hooks/useSessionKey';
import { useTentative } from '@/data/hooks/useTentative';
import { rememberBurner } from '@/auth/burners';

import { useRouting } from '@/data/hooks/useRouting';
import { PRIVACY, type PrivacyGrade } from '@/lib/privacy';
import { mediaUrls, VIDEO_URL } from '@/lib/mediaUrls';
import { RenderedContent } from '@/components/RenderedContent';


/** Content/image budget past which a note is collapsed with a fade. */
const CLAMP_THRESHOLD = 420;

const IMAGE_CLAMP_COUNT = 2;

/** Markdown reduced to plain prose for preview contexts. */
const stripMd = (md: string): string => md
  .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/^#{1,6}\s+/gm, '')
  .replace(/[*_`>~]/g, '')
  .trim();
/** Long urls in gated-media duds, kept to one line: truncated, and
 * wrapped anywhere (break-all) so no host runs the card wide. */
const truncatedUrl = (url: string): string => (url.length > 80 ? `${url.slice(0, 77)}…` : url);

/** A feed video with a real thumbnail: once the metadata preload has
 * the first frame, seek a beat in and paint it to a canvas as the
 * poster — no second fetch, nothing beyond what preload="metadata"
 * already brought. Codecs that refuse to paint keep the bare player
 * (the failed attempt is recorded so it never retries). */
const VideoWithFirstFrame = ({ src, className }: { src: string; className?: string }) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [poster, setPoster] = useState<string | null>(null);

  const captureFrame = () => {
    const video = videoRef.current;
    if (!video || poster !== null || video.videoWidth === 0) return;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d')?.drawImage(video, 0, 0);
      setPoster(canvas.toDataURL('image/jpeg', 0.7));
    } catch {
      setPoster(null);
    }
  };

  return (
    <video
      ref={videoRef}
      src={src}
      controls
      preload="metadata"
      poster={poster ?? undefined}
      className={className}
      onLoadedMetadata={() => {
        const video = videoRef.current;
        if (video && video.currentTime === 0) video.currentTime = 0.1;
      }}
      onSeeked={captureFrame}
      onCanPlay={captureFrame}
    />
  );
};

/** One media item from an event: <img> or <video> (with controls), fetched
 * through the transport layer via useAsset. Failures are visible — a media
 * layer that fails silently is undebuggable. Images with `onOpen` zoom into
 * the note's lightbox.
 *
 * With media off in settings the item renders a dud card — the url and an
 * explicit load button — and fetches nothing until clicked: auto-fetching
 * gated media would beacon every server it names. */
const MediaItem = ({ url, alt, onOpen, tile = false }: { url: string; alt: string; onOpen?: () => void; tile?: boolean }) => {
  const { config } = useAppContext();
  const [loadRequested, setLoadRequested] = useState(false);
  const auto = config.mediaEnabled || loadRequested;
  const { url: src, error, ref } = useAsset(auto ? url : undefined);
  const frame = tile ? 'aspect-square w-full rounded-sm object-cover' : 'max-h-96 w-full rounded-sm object-cover';
  if (!auto) {
    return (
      <div className="flex h-20 w-full flex-col items-center justify-center gap-1 rounded-sm border bg-muted px-2 text-center">
        <span className="text-muted-foreground w-full break-all font-mono text-[10px]">
          {truncatedUrl(url)}
        </span>
        <Button variant="outline" size="sm" onClick={() => setLoadRequested(true)}>
          load
        </Button>
      </div>
    );
  }
  if (!src) {
    if (error) {
      return (
        <div className="flex h-20 w-full items-center justify-center rounded-sm border border-dashed px-2 text-center font-mono text-[10px] text-red-500">
          media failed: {error}
        </div>
      );
    }
    return (
      <div ref={ref} className="w-full rounded-sm bg-muted">
        <Loading text="loading media…" className="h-32 py-0" />
      </div>
    );
  }
  if (VIDEO_URL.test(url)) {
    return (
      <div ref={ref}>
        <VideoWithFirstFrame src={src} className={frame} />
      </div>
    );
  }
  return (
    <div ref={ref}>
      {onOpen ? (
        <LightboxTrigger label="open image" onOpen={onOpen} className="w-full">
          <img src={src} alt={alt} className={frame} loading="lazy" decoding="async" />
        </LightboxTrigger>
      ) : (
        <img src={src} alt={alt} className={frame} loading="lazy" decoding="async" />
      )}
    </div>
  );
};

const KIND_LABELS: Record<number, string> = {
  6: 'repost',
  16: 'repost',
  20: 'picture',
  21: 'video',
  1063: 'file',
  30023: 'long-form',
};

/** The derived-kind marker on a note header — repost, quote, picture…
 * Deliberately loud in the app's one accent (copper): a derived note
 * never reads as a top-level post at a glance. Value chips stay quiet;
 * kind is not a value. */
const KindTag = ({ children }: { children: React.ReactNode }) => (
  <span className="bg-copper text-copper-foreground rounded-sm px-2 py-0.5 font-mono text-xs font-bold leading-none">
    {children}
  </span>
);

/** Embedded event of a repost, if parseable: kind 6 wraps a note,
 * JSON in content. Unparseable content renders as text, as before. */
const repostedEvent = (event: NostrEvent | Rumor): NostrEvent | null => {
  if (event.kind !== 6 && event.kind !== 16) return null;
  try {
    return JSON.parse(event.content) as NostrEvent;
  } catch {
    return null;
  }
};

import { CarouselNav } from '@/components/CarouselNav';

/** Hidden loader — mounting it pulls the image through the transport
 * (memory-cached, so a later mount renders instantly). Rendered when the
 * user first interacts with a carousel: seeing one picture signals the
 * intent to step through the rest. */
const CarouselPreload = ({ url }: { url: string }) => {
  useAsset(url);
  return null;
};

/** A note's images when there are several: one at a time in a fixed
 * stage (loading/absent images never resize the note), stepped through
 * with the lightbox's nav chrome. The first mousedown on the carousel
 * preloads every other image. The showing image opens the note's
 * lightbox on that image, like any other media click. */
const MediaCarousel = ({ urls, alt, onOpen }: { urls: readonly string[]; alt: string; onOpen: (index: number) => void }) => {
  const { config } = useAppContext();
  const [index, setIndex] = useState(0);
  const [engaged, setEngaged] = useState(false);
  const show = urls[index]!;
  return (
    <div
      className="mt-1"
      data-testid="media-carousel"
      onMouseDown={() => setEngaged(true)}
    >
      <div className="aspect-[4/3] w-full overflow-hidden rounded-sm bg-muted">
        <div className="flex size-full items-center justify-center">
          <MediaItem url={show} alt={alt} onOpen={() => onOpen(index)} />
        </div>
      </div>
      <CarouselNav count={urls.length} index={index} onIndex={setIndex} />
      {engaged && config.mediaEnabled && urls.map((url) => (
        url === show ? null : <CarouselPreload key={url} url={url} />
      ))}
    </div>
  );
};

/** The media layout for a note: one image renders alone; several render
 * as the carousel. Used by the note body and embedded notes alike. */
const MediaGrid = ({ urls, alt, onOpen }: { urls: readonly string[]; alt: string; onOpen?: (index: number) => void }) => {
  if (urls.length === 0) return null;
  if (urls.length === 1) {
    return <div className="mt-1 flex"><MediaItem url={urls[0]!} alt={alt} onOpen={onOpen ? () => onOpen(0) : undefined} /></div>;
  }
  if (!onOpen) {
    // No lightbox to open (a context render): fall back to tiles.
    return (
      <div className="mt-1 grid grid-cols-2 gap-1">
        {urls.map((url) => (
          <MediaItem key={url} url={url} alt={alt} tile />
        ))}
      </div>
    );
  }
  return <MediaCarousel urls={urls} alt={alt} onOpen={onOpen} />;
};


/** Reply affordance: names the author of the parent event (the person
 * actually replied to). Prefers the loaded parent event's pubkey; until
 * then uses the NIP-10 e-tag author when present. */
const ReplyContext = ({
  parentPubkey,
  settled,
  loaded,
}: {
  parentPubkey: string | undefined;
  settled: boolean;
  loaded: boolean;
}) => {
  const { metadata } = useProfile(parentPubkey);
  const name = metadata?.display_name || metadata?.name;
  const href = parentPubkey ? profileHref(parentPubkey) : undefined;
  const shortNpub = parentPubkey ? `${npubOf(parentPubkey).slice(0, 10)}…` : '';
  return (
    <div className="text-muted-foreground flex items-center gap-1 text-xs">
      <CornerDownRight className="size-3" />
      {parentPubkey && href ? (
        <ProfileHoverCard pubkey={parentPubkey}>
          <Link to={href} className="underline underline-offset-2 hover:decoration-foreground">
            replying to {name ?? shortNpub}
          </Link>
        </ProfileHoverCard>
      ) : (
        <span>replying to…</span>
      )}
      {!settled && <span className="text-muted-foreground/60">· fetching parent…</span>}
      {settled && !loaded && (
        <span className="text-muted-foreground/60">· parent not on your relays</span>
      )}
    </div>
  );
};

/**
 * The referenced note inside its actor's: the original author's note,
 * above the derived action — repost, quote, reply — so every derived
 * kind reads the same way, thread order. One rendering for all three
 * states (note, loading, missing) and both formats (JSON-embedded and
 * tag-referenced). The box is capped, scaled down and dimmed — the
 * reference is context, not content: a huge parent cannot stretch the
 * card, the loader occupies the box the note will (nothing jumps), and
 * a clipped parent gets the note body's own treatment — a bottom fade
 * and 'read more' to expand in place, no forced scrolling.
 */
const ReferencedNote = ({ event, pending, debug }: {
  event: NostrEvent | undefined;
  pending: boolean;
  /** For a tag-referenced miss: what we were looking for and where —
   * enough to debug a parent that never arrived. */
  debug?: { id: string; author?: string; hints?: readonly string[] };
}) => {
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  // Clipped = content taller than the capped box: drives the fade and
 // the read-more affordance. Re-measured when the content changes and —
 // where available — when late-loading media resizes it after paint.
  useEffect(() => {
    const box = boxRef.current;
    if (!box || expanded) return;
    const check = () => setClipped(box.scrollHeight > box.clientHeight + 2);
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(check);
    observer.observe(box);
    for (const child of box.children) observer.observe(child);
    return () => observer.disconnect();
  }, [event, pending, expanded]);

  return (
    // Dashed border + inset shadow carry the reference state — this is a
    // contained parent, not a card of its own — and the cap sizes to its
    // content: a one-line parent takes one line, a huge one stops at the
    // cap. The read-more lives on the note it expands, gradient-backed so
    // it never floats on raw text.
    <div className="border-border/70 relative mt-2 rounded-sm border border-dashed [box-shadow:inset_0_2px_8px_color-mix(in_srgb,currentColor_10%,transparent)]">
      <div
        ref={boxRef}
        data-testid="referenced-note"
        className={cn(
          'transition-[opacity,zoom] max-h-44 overflow-hidden duration-200 ease-out',
          !expanded && 'opacity-75 [zoom:0.6]',
          expanded && 'max-h-none overflow-visible',
        )}
      >
        {event ? (
          <Note event={event} showContext={false} clamp={false} />
        ) : pending ? (
          <Loading text="loading note" className="py-6" />
        ) : (
          <div className="flex items-center justify-between gap-2 py-2 pr-1 pl-2">
            <p className="text-muted-foreground text-xs">note not on your relays</p>
            {debug && <MissingNoteInfo debug={debug} />}
          </div>
        )}
      </div>
      {clipped && (
        <div className="from-privacy-public via-privacy-public/90 to-transparent absolute inset-x-0 bottom-0 flex justify-center bg-gradient-to-t pt-5 pb-1">
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground h-6 px-2"
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? 'show less' : 'read more'}
          </Button>
        </div>
      )}
    </div>
  );
};

/** The missing reference inspector: the id we were looking for, linked
 * so it can be opened directly, plus the relay plan that would have
 * found it — the same debug rows the event info dialog shows. */
const MissingNoteInfo = ({ debug }: { debug: { id: string; author?: string; hints?: readonly string[] } }) => {
  const [open, setOpen] = useState(false);
  const href = eventHref(debug.id, debug.author);
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="text-muted-foreground h-6 w-6 shrink-0"
        onClick={() => setOpen(true)}
        aria-label="missing note info"
      >
        <Info className="size-3.5" />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <SmoothDialogContent>
          <DialogHeader className="px-6 pt-6">
            <DialogTitle className="text-lg font-semibold leading-none tracking-tight">
              missing note
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 px-6 pb-6 pt-4">
            <p className="text-muted-foreground text-sm">
              looked for this note and no relay in the plan below served it.
            </p>
            <div className="flex gap-2 text-sm">
              <span className="text-muted-foreground w-20 shrink-0">id</span>
              {href ? (
                <Link className="text-primary break-all underline underline-offset-2" to={href}>
                  {debug.id}
                </Link>
              ) : (
                <span className="break-all font-mono text-xs">{debug.id}</span>
              )}
            </div>
            <RelayDebugRows id={debug.id} author={debug.author} foundOn={debug.hints} />
          </div>
        </SmoothDialogContent>
      </Dialog>
    </>
  );
};

const fmt = (n: number, capped: boolean): string => `${n}${capped ? '+' : ''}`;

/** Replies: same two-part shape, but both halves are the note route —
 * replies are notes, opened with the existing note-opening UI, never
 * listed as people. The count still reads as unknown-while-fetching. */
export const ReplyCount = ({
  replies,
  pending,
  capped,
  onReplies,
  href,
}: {
  replies: number;
  pending: boolean;
  capped: boolean;
  onReplies?: () => void;
  href?: string;
}) => (
  <span className="inline-flex items-center gap-0.5">
    {/* Mobile reactions row spec: the row is justify-between — reply
        flush left (aligned with the text above), caret flush right,
        equal gaps between all four groups; icon and count snug. */}
    {href ? (
      <Link
        to={href}
        className="text-muted-foreground inline-flex h-11 cursor-pointer items-center justify-center pl-0 pr-1.5 hover:text-foreground sm:h-auto sm:pl-0.5 sm:pr-0.5"
        aria-label="open replies"
      >
        <MessageCircle className="size-5 sm:size-3.5" />
      </Link>
    ) : (
      <button
        type="button"
        className="text-muted-foreground inline-flex h-11 cursor-pointer items-center justify-center pl-0 pr-1.5 hover:text-foreground sm:h-auto sm:pl-0.5 sm:pr-0.5"
        onClick={onReplies}
        aria-label="reply"
      >
        <MessageCircle className="size-5 sm:size-3.5" />
      </button>
    )}
    {replies === 0 && !pending ? (
      <span
        className={cn('text-muted-foreground inline-flex h-11 items-center px-0.5 sm:h-auto sm:px-0', countNumberClass)}
        aria-label="replies"
        data-testid="count-reply"
      >
        0
      </span>
    ) : href ? (
      <Link
        to={href}
        className={cn('text-muted-foreground inline-flex h-11 cursor-pointer items-center px-0.5 hover:text-foreground sm:h-auto sm:px-0', countNumberClass)}
        aria-label="replies"
        data-testid="count-reply"
      >
        {pending ? <Loader2 className="size-5 animate-spin sm:size-3" /> : (
          <span className="underline underline-offset-2">{fmt(replies, capped)}</span>
        )}
      </Link>
    ) : onReplies ? (
      <button
        type="button"
        onClick={onReplies}
        className={cn('text-muted-foreground inline-flex h-11 cursor-pointer items-center px-0.5 hover:text-foreground sm:h-auto sm:px-0', countNumberClass)}
        aria-label="replies"
        data-testid="count-reply"
      >
        {pending ? <Loader2 className="size-5 animate-spin sm:size-3" /> : (
          <span className="underline underline-offset-2">{fmt(replies, capped)}</span>
        )}
      </button>
    ) : (
      <span
        className={cn('text-muted-foreground inline-flex h-11 items-center px-0.5 sm:h-auto sm:px-0', countNumberClass)}
        aria-label="replies"
        data-testid="count-reply"
      >
        {pending ? <Loader2 className="size-5 animate-spin sm:size-3" /> : (
          <span className="underline underline-offset-2">{fmt(replies, capped)}</span>
        )}
      </span>
    )}
  </span>
);

const NoteMeta = ({
  foundOn,
  route,
  client,
}: {
  foundOn?: string[];
  route?: 'tor' | 'direct';
  client?: string;
}) => {
  if ((!foundOn || foundOn.length === 0) && !route && !client) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1 pt-1.5">
      {foundOn?.map((url) => (
        <RelayPill key={url} url={url} />
      ))}
      {client && <Chip>via {client}</Chip>}
      {route && <RoutePill route={route} />}
    </div>
  );
};
/** Bring one card to the top of its scroll container. FLIP, not
 * scrollTop animation: the scroller freezes for the flight and the
 * content itself is translated (GPU transform — no layout reads, so a
 * feed that loads or prepends mid-flight cannot perturb it); the
 * handoff is one atomic scrollTop correction measured fresh. Animating
 * scrollTop directly fought live content and scroll anchoring — the
/** A flight in progress: a second scroll force-finishes it first —
 * overlapping transforms on the same content stack up and misland. */
let activeFlight: (() => void) | undefined;

const scrollCardToTop = (card: HTMLElement, durationMs = 550): void => {
  let scroller: HTMLElement | null = card.parentElement;
  // 'hidden' counts: while panes are open the feed column is frozen with
  // overflow-y-hidden, and hidden boxes are still programmatically
  // scrollable — exactly what the handoff needs.
  while (scroller && !['auto', 'scroll', 'hidden'].includes(getComputedStyle(scroller).overflowY)) {
    scroller = scroller.parentElement;
  }
  if (!scroller) return;
  const content = scroller.firstElementChild as HTMLElement | null;
  if (!content) return;
  const scrollerRect = scroller.getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  // How far the card sits below its destination (PIN_OFFSET in),
  // pre-freeze. Pin always targets the top — visible or not: the anchor
  // ring and dimming make the card the column's focus, and a "visible,
  // leave it" skip strands the last feed item mid-column.
  const delta = cardRect.top - scrollerRect.top - PIN_OFFSET;
  if (Math.abs(delta) < 2) return;
  // Finish any in-flight scroll before starting this one.
  activeFlight?.();
  const prevOverflow = scroller.style.overflow;
  scroller.style.overflow = 'hidden';
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    content.style.transform = '';
    scroller!.style.overflow = prevOverflow;
    activeFlight = undefined;
  };
  const easeInOut = (t: number): number =>
    t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  const t0 = performance.now();
  const step = (now: number): void => {
    const t = Math.min(1, (now - t0) / durationMs);
    content.style.transform = `translateY(${-delta * easeInOut(t)}px)`;
    if (t < 1) {
      requestAnimationFrame(step);
      return;
    }
    // Handoff, one frame: drop the transform, jump scrollTop to the
    // freshly measured position. Same paint — invisible.
    finish();
    const live = scroller!.scrollTop
      + card.getBoundingClientRect().top
      - scroller!.getBoundingClientRect().top
      - PIN_OFFSET;
    const max = scroller!.scrollHeight - scroller!.clientHeight;
    scroller!.scrollTop = Math.max(0, Math.min(live, max));
  };
  activeFlight = finish;
  requestAnimationFrame(step);
};

const NoteImpl = ({ event, wrapper, foundOn, route, linkReplies = true, showContext = true, clamp = true, onReplies, onOpen, anchored, replyCek, onEdit, onDelete, edited = false, onEditHistory, children }: {
  event: NostrEvent | Rumor;
  /** Present when the item is private: the kind 1370/1470 wrapper. */
  wrapper?: NostrEvent;
  foundOn?: string[];
  route?: 'tor' | 'direct';
  linkReplies?: boolean;
  /** Feed-only: render the replied-to parent inline. Thread pages pass
   * false — the parent is already above, so replies read as replies. */
  showContext?: boolean;
  /** False inside a reference box: the box owns the clipping (fade +
   * read more), so the note must not clamp itself a second time. */
  clamp?: boolean;
  /** The conversation's reply CEK — lets the info dialog decode a 1470. */
  replyCek?: Uint8Array;
  onReplies?: () => void;
  /** Open this note elsewhere (a column) instead of navigating — body
   * click and the reply count both route here. */
  onOpen?: () => void;
  /** True when the column to the right pertains to this note: it stays
   * lit (and ringed) while its column dims everything else. Undefined
   * lets the feed-level default apply (first open pane's note). */
  anchored?: boolean;
  /** Present when the item is editable (private notes): publish a
   * revision with this content. */
  onEdit?: (content: string) => void;
  /** Present when the parent owns deletion (a private note deletes its
   * whole conversation). Falls back to a single-event NIP-09. */
  onDelete?: () => void;
  /** True when the item has superseded versions — renders an 'edited' mark. */
  edited?: boolean;
  /** Opens the item's edit history (the parent owns the dialog). */
  onEditHistory?: () => void;
  /** Extra rows in the action area — private items mount their own
   * reaction count here (conversation data, not relay data). */
  children?: React.ReactNode;
}) => {
  const { config } = useAppContext();
  const { metadata, pending: authorPending } = useProfile(event.pubkey);
  const [expanded, setExpanded] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [metaOpen, setMetaOpen] = useState(false);
  const [openMedia, setOpenMedia] = useState<number | null>(null);
  const isPrivate = wrapper !== undefined;
  // A live optimistic copy reads its store entity key: the wrapper id for
  // sealed items (the store holds kind 1370/1470 wrappers), the event id
  // for public ones. Dimmed until the relay-confirmed copy arrives.
  const tentative = useTentative(isPrivate ? wrapper?.id : event.id);
  const grade: PrivacyGrade = isPrivate ? 'private' : 'public';
  const { user } = useCurrentUser();
  const mine = !!user && event.pubkey === user.pubkey;
  const { request, dialog: broadcastDialog } = useBroadcastFlow();
  const { relays: planRelays } = useRouting();
  // Where this note was actually served from, read from the store rather
  // than threaded as a prop: every surface (feed, profile, panes) then
  // routes parent fetches, engagement and links to the relays that hold
  // the note — not just to ours. The prop stays authoritative where a
  const { foundOn: servedFrom, route: servedRoute } = useProvenance(event.id);
  const foundOnRelays = foundOn ?? servedFrom;
  // Where this note circulates and where its author reads: the audience
  // any engagement on it (reply, reaction, repost, deletion) addresses
  // alongside our own outbox.
  const parentAudience = { foundOn: foundOnRelays ?? [], author: event.pubkey };
  const sessionSk = useSessionKey();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const startEdit = () => {
    setDraft(event.content);
    setEditing(true);
  };

  // A repost is a broadcast like everything else — same modal, same
  // queue. The identity is a choice: the modal's burner switch
  // re-signs the kind 6 under a throwaway key before anything queues.
  // Clicking again takes it back — that deletion is pinned to the key
  // the repost was published with.
  const repostRequest = (burner: Uint8Array | null): PendingBroadcast => {
    const signer = burner ?? sessionSk!;
    const identity = burner ? getPublicKey(burner) : user!.pubkey;
    const engaged = finalizeEvent({
      kind: 6, content: '',
      tags: [['e', event.id], ['p', event.pubkey]],
      created_at: nowSec(),
    }, signer);
    return {
      grade: burner ? 'medium' : 'public',
      label: 'repost',
      content: `repost of ${event.id.slice(0, 16)}…`,
      identityPubkey: identity,
      identityNote: burner ? 'burner' : undefined,
      relays: planRelays({ kind: 'publish', eventKind: engaged.kind, parent: parentAudience }),
      events: [engaged],
      setBurner: (next) => repostRequest(next),
      onEnqueued: () => { if (burner) rememberBurner(user!.pubkey, identity); },
    };
  };
  const confirmRepost = () => {
    if (reposted) {
      const mine = feed.reposts.find((r) => r.pubkey === user!.pubkey)!;
      void user!.signer.signEvent({
        kind: 5, content: '', tags: [['e', mine.id]], created_at: nowSec(),
      }).then((deletion) => {
        request({
          grade: 'public',
          label: 'repost deletion',
          content: 'delete your repost',
          identityPubkey: user!.pubkey,
          relays: planRelays({ kind: 'publish', eventKind: deletion.kind, parent: parentAudience }),
          events: [deletion],
        });
      });
      return;
    }
    request(repostRequest(null));
  };

  // Public deletion previews in the broadcast modal like everything
  // else; private kinds flow up through onDelete instead.
  const confirmDelete = () => {
    if (onDelete) {
      onDelete();
      return;
    }
    void (async () => {
      const tags: string[][] = [['e', (event as NostrEvent).id]];
      const tag = clientTagOf(config.clientTag, (event as NostrEvent).id);
      if (tag) tags.push(['client', tag]);
      const deletion = await user!.signer.signEvent({
        kind: 5, content: '', tags, created_at: nowSec(),
      });
      request({
        grade: 'public',
        label: 'deletion',
        content: 'delete this event from your relays',
        identityPubkey: (event as NostrEvent).pubkey,
        relays: planRelays({ kind: 'publish', eventKind: deletion.kind, parent: parentAudience }),
        events: [deletion],
      });
    })();
  };

  const saveEdit = () => {
    const content = draft.trim();
    if (!content || !onEdit) return;
    onEdit(content);
    setEditing(false);
  };
  const navigate = useNavigate();
  const selfHref = useMemo(
    () => eventHref(event.id, event.pubkey, foundOnRelays ?? []),
    [event.id, event.pubkey, foundOnRelays],
  );
  // Column opening: an explicit onOpen wins (a pane's replies name their
  // depth); otherwise a public note inside the column system opens one,
  // and only where panes fit — mobile keeps navigating as before. With
  // panes already open the feed is dimmed context: clicking it closes
  // them (back), it doesn't pivot to a new note.
  const stack = useColumns();
  // Any note inside the column system opens a pane — public and sealed
  // alike; the pane switches its data source on the flag.
  const openInColumn = stack?.enabled
    ? () => {
        if (stack.columns.length > 0) {
          stack.closeAll();
          return;
        }
        stack.open({
          id: event.id,
          author: event.pubkey,
          // Relay hints are for public fetches; a sealed pointer reads the
          // decrypted conversation instead, so it carries none.
          relays: wrapper === undefined ? foundOnRelays : undefined,
          private: wrapper !== undefined,
        });
      }
    : undefined;
  const openNote = onOpen ?? openInColumn;
  const countsRef = useRef<HTMLDivElement>(null);
  /** Every open path — body click, reply count — opens the pane and then
   *  scrolls this card to the top of its column. Two frames after the
   *  commit: layout measured post-paint, nothing left to fight it. */
  const openAndScroll = (element: HTMLElement | null) => {
    if (!openNote) return;
    const card = element?.closest('[data-slot="card"]');
    openNote();
    if (!card) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => scrollCardToTop(card as HTMLElement));
    });
  };
  const openSelf = (e: React.MouseEvent) => {
    // Interactive chrome keeps its own click meaning; text selection is
    // not an open; anything inside a nested referenced note belongs to
    // that note's own card handler (this one stops propagation).
    if ((e.target as HTMLElement).closest('a, button, input, textarea, video, audio, [contenteditable]')) return;
    const selection = window.getSelection();
    if (selection && selection.toString().length > 0) return;
    e.stopPropagation();
    if (openNote) {
      openAndScroll(e.currentTarget as HTMLElement);
      return;
    }
    if (selfHref) navigate(selfHref);
  };
  const isAnchored = anchored ?? (!onOpen && !!stack && stack.columns[0]?.id === event.id);
  const displayName = metadata?.display_name || metadata?.name;
  const npub = useMemo(() => npubOf(event.pubkey), [event.pubkey]);
  const href = profileHref(event.pubkey);
  // Derived per-event work — memoized on the event reference so the
  // common re-render (same event, new sibling churn) never re-parses
  // the repost JSON, re-extracts media, or re-runs nip10.
  const embedded = useMemo(() => repostedEvent(event), [event]);
  const media = useMemo(() => mediaUrls(event), [event]);
  const allMedia = useMemo(
    () => [...media, ...(embedded ? mediaUrls(embedded) : [])],
    [media, embedded],
  );
  // Reposts (6/16) have no body of their own: the content is the embedded
  // note (or empty), and the e tag points at the reposted note — never a
  // reply parent. The reposted author rides the p tag (NIP-18).
  const isRepost = event.kind === 6 || event.kind === 16;
  const repostId = isRepost && !embedded ? event.tags.find(([n]) => n === 'e')?.[1] : undefined;
  const repostAuthor = isRepost ? event.tags.find(([n]) => n === 'p')?.[1] : undefined;
  const isLongform = !isRepost && event.kind === 30023;
  const longformTitle = isLongform
    ? event.tags.find(([n]) => n === 'title')?.[1]
    : undefined;
  // Longform preview: the markdown stripped to prose, clamped like any
  // other note (fade + read more). The title renders as a heading and
  // the cover lands in the media grid.
  const renderedText = useMemo(
    () => isRepost ? '' : (event.kind === 30023 ? stripMd(event.content) : event.content),
    [event, isRepost],
  );
  const clampable = useMemo(
    () => clamp && !isRepost && (renderedText.length > CLAMP_THRESHOLD || allMedia.length > IMAGE_CLAMP_COUNT),
    [clamp, isRepost, renderedText, allMedia],
  );
  const kindLabel = KIND_LABELS[event.kind];
  const quoteTag = !isRepost ? event.tags.find(([n]) => n === 'q') : undefined;
  const quotedId = quoteTag?.[1];
  const quotedAuthor = quoteTag?.[3];
  const quotedRelays = useMemo(() => quoteTag?.[2] ? [quoteTag[2]] : [], [quoteTag]);
  const quotedViaTag = quoteTag !== undefined;
  // A reply carries its parent in e tags — nip10.parse resolves root/reply
  // markers (and legacy positional tags). The replied-to *person* is the
  // author of the reply-target event — never "last p tag" (p tags are
  // unordered; reverse-iteration often puts the thread OP last).
  const nip10Ref = useMemo(
    () => !isRepost && !quotedViaTag && !isPrivate ? nip10.parse(event) : undefined,
    [event, isRepost, quotedViaTag, isPrivate],
  );
  const parentId = nip10Ref?.reply?.id ?? nip10Ref?.root?.id;
  const taggedAuthor =
    nip10Ref?.reply?.author
    ?? (nip10Ref?.profiles?.length === 1 ? nip10Ref.profiles[0].pubkey : undefined);
  // Parent routing: the e-tag relay hint first, then wherever this very
  // note was served from — a reply usually lives beside its parent.
  const parentHints = useMemo(
    () => [
      ...(nip10Ref?.reply?.relays ?? nip10Ref?.root?.relays ?? []),
      ...(foundOnRelays ?? []),
    ],
    [nip10Ref, foundOnRelays],
  );
  const feed = useEngagementFeed(isPrivate ? undefined : event.id);
  const reposted = !!user && feed.reposts.some((r) => r.pubkey === user.pubkey);
  const reacted = !!user && feed.reactions.some((r) => r.pubkey === user.pubkey);
  const quoted = useEvent(quotedId, { author: quotedAuthor, hints: quotedRelays });
  const parent = useEvent(parentId, { author: taggedAuthor, hints: parentHints });
  const repostTarget = useEvent(repostId, { author: repostAuthor, hints: foundOnRelays });
  // One nested slot for every derived action: the repost embeds (or,
  // failing that, the fetched e-tag target), the quote's q-tag target,
  // and the reply's parent — the original author's note, inside this
  // card, under a left rule. At most one applies per event kind.
  const referenced = embedded
    ?? (isRepost ? repostTarget.event : undefined)
    ?? (quotedViaTag ? quoted.event : undefined)
    ?? (showContext && parentId ? parent.event : undefined);
  const referencedPending = !embedded && (
    isRepost ? repostTarget.pending
      : quotedViaTag ? quoted.pending
        : showContext && parentId ? parent.pending
          : false
  );
  // A reply's parent is context: it renders above the reply body, thread
  // order. Quotes and reposts embed their target below the body — there
  // the referenced note IS the content, not context for it.
  const parentContext = showContext && parentId !== undefined;
  // The identity is a choice: the modal's burner switch re-signs the
  // kind 7 under a throwaway key; the un-react is pinned to whichever
  // key the visible reaction was published with.
  const reactionRequest = (emoji: string, burner: Uint8Array | null): PendingBroadcast => {
    const signer = burner ?? sessionSk!;
    const identity = burner ? getPublicKey(burner) : user!.pubkey;
    const reaction = finalizeEvent({
      kind: 7, content: emoji,
      tags: [['e', event.id], ['p', event.pubkey]],
      created_at: nowSec(),
    }, signer);
    return {
      grade: burner ? 'medium' : 'public',
      label: 'reaction',
      content: `${emoji} on ${event.id.slice(0, 16)}…`,
      identityPubkey: identity,
      identityNote: burner ? 'burner' : undefined,
      relays: planRelays({ kind: 'publish', eventKind: reaction.kind, parent: parentAudience }),
      events: [reaction],
      setBurner: (next) => reactionRequest(emoji, next),
      onEnqueued: () => { if (burner) rememberBurner(user!.pubkey, identity); },
    };
  };
  const react = (emoji: string) => {
    if (!user) return;
    const mine = feed.reactions.find((r) => r.pubkey === user.pubkey);
    if (mine) {
      void user.signer.signEvent({
        kind: 5, content: '', tags: [['e', mine.id]], created_at: nowSec(),
      }).then((deletion) => {
        request({
          grade: 'public',
          label: 'reaction deletion',
          content: `delete your ${mine.content} reaction`,
          identityPubkey: user.pubkey,
          relays: planRelays({ kind: 'publish', eventKind: deletion.kind, parent: parentAudience }),
          events: [deletion],
        });
      });
      return;
    }
    request(reactionRequest(emoji, null));
  };
  // Prefer the fetched parent's pubkey; fall back to NIP-10 e-tag author or
  // a lone p tag. Never profiles.at(-1).
  const parentPubkey = parent.event?.pubkey ?? taggedAuthor;
  const clientTag = event.tags.find(([n]) => n === 'client')?.[1];
  const altText = event.tags.find(([n]) => n === 'alt')?.[1] ?? 'image from a followed author';
  return (
    <Card
      data-anchor={isAnchored || undefined}
      onClick={openSelf}
      className={cn(
        'py-0 transition-opacity',
        (openNote || selfHref) && 'cursor-pointer',
        tentative && 'opacity-50',
        PRIVACY[grade].surface,
      )}
    >
      <CardContent className="flex gap-3 px-4 py-3">
        {href ? (
          <ProfileHoverCard pubkey={event.pubkey}>
            <Link to={href} className="shrink-0 self-start" aria-label="profile">
              <ProfileAvatar
                pubkey={event.pubkey}
                metadata={metadata}
                waitingMetadata={authorPending}
                className="size-10"
              />
            </Link>
          </ProfileHoverCard>
        ) : (
          <ProfileAvatar
            pubkey={event.pubkey}
            metadata={metadata}
            waitingMetadata={authorPending}
            className="size-10 shrink-0"
          />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-baseline gap-2">
            {href ? (
              <ProfileHoverCard pubkey={event.pubkey}>
                <Link to={href} className="truncate text-sm font-bold hover:underline">
                  {displayName ?? `${npub.slice(0, 10)}…`}
                </Link>
              </ProfileHoverCard>
            ) : (
              <span className="truncate text-sm font-bold">
                {displayName ?? `${npub.slice(0, 10)}…`}
              </span>
            )}
            <span className="text-privacy-public-muted shrink-0 text-sm">
              {formatTimestamp(event.created_at)}
            </span>
            {edited && (
              <button
                type="button"
                onClick={onEditHistory}
                className="text-privacy-public-muted shrink-0 text-xs hover:underline"
                aria-label="edit history"
              >
                edited
              </button>
            )}
            {(kindLabel || quotedViaTag || parentContext) && (
              <span className="flex shrink-0 items-center">
                <KindTag>{kindLabel ?? (quotedViaTag ? 'quoted' : 'reply')}</KindTag>
              </span>
            )}
            <Button
              variant="ghost"
              size="icon"
              className="ml-auto h-6 w-6 shrink-0 text-muted-foreground"
              onClick={() => setInfoOpen(true)}
              aria-label="event info"
            >
              <Info className="size-3.5" />
            </Button>
            {onEdit && mine && !editing && (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 shrink-0 text-muted-foreground"
                onClick={startEdit}
                aria-label="edit note"
              >
                <Pencil className="size-3.5" />
              </Button>
            )}
            {mine && (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 shrink-0 text-muted-foreground"
                onClick={confirmDelete}
                aria-label="delete note"
              >
                <Trash2 className="size-3.5" />
              </Button>
            )}
          </div>
          {editing ? (
            <Composer
              value={draft}
              onChange={setDraft}
              onSubmit={saveEdit}
              onCancel={() => setEditing(false)}
              variant="edit"
              grade={isPrivate ? 'private' : 'public'}
            />
          ) : (
          <>
          {showContext && parentId && (
            <ReplyContext
              parentPubkey={parentPubkey}
              settled={!parent.pending}
              loaded={!!parent.event}
            />
          )}
          {(parentContext || quotedViaTag || isRepost) && (
            <ReferencedNote
              event={referenced}
              pending={referencedPending}
              debug={
                parentContext ? { id: parentId!, author: taggedAuthor, hints: parentHints }
                : quotedViaTag && quotedId ? { id: quotedId, author: quotedAuthor, hints: quotedRelays }
                : repostId ? { id: repostId, author: repostAuthor, hints: foundOnRelays }
                : undefined
              }
            />
          )}

          {/* Body: hard max-height with a bottom fade when collapsed — no
              note may dominate the screen, whatever its text or images. */}
          <div className="relative">
            <div className={clampable && !expanded ? 'max-h-80 overflow-hidden' : ''}>
              {isLongform && longformTitle && (
                <p className="text-base font-semibold leading-snug">{longformTitle}</p>
              )}
              {!isRepost && (
                <div className="mt-1 whitespace-pre-wrap break-words text-sm">
                  <RenderedContent content={renderedText} grade={grade} />
                </div>
              )}
              {!isRepost && <MediaGrid urls={media} alt={altText} onOpen={setOpenMedia} />}
            </div>
            {clampable && !expanded && (
              <div className={cn('pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-privacy-public to-transparent')} />
            )}
          </div>

          {clampable && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-0 text-muted-foreground"
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? 'show less' : 'read more'}
            </Button>
          )}
          </>
          )}



          {!isPrivate && (
            <div ref={countsRef} className="text-privacy-public-muted flex items-center justify-between gap-0 pt-1 text-sm md:justify-start md:gap-4" data-testid="note-counts">
              <ReplyCount
                replies={feed.replies}
                pending={feed.pending}
                capped={feed.capped}
                onReplies={openNote ? () => openAndScroll(countsRef.current) : onReplies}
                href={openNote || !linkReplies ? undefined : selfHref}
              />
              {/* zaps: no send/receive yet — the row ships without it
              <Count icon={<Zap className="size-4" />} count={...} label="zaps" /> */}
              <EngagementCount
                icon={<Repeat className="size-5 sm:size-3.5" />}
                count={feed.reposts.length}
                capped={feed.repostsCapped}
                pending={feed.pending}
                mine={reposted}
                tab="reposts"
                reactions={feed.reactions.map((r) => ({ ...r, grade: 'public' as const }))}
                reposts={feed.reposts.map((r) => ({ ...r, grade: 'public' as const }))}
                onEngage={() => void confirmRepost()}
                ariaLabel="repost"
              />
              <EngagementCount
                icon={<Heart className={cn('size-5 sm:size-4', reacted && 'fill-current')} />}
                count={feed.reactions.length}
                capped={feed.reactionsCapped}
                pending={feed.pending}
                mine={reacted}
                tab="reactions"
                reactions={feed.reactions.map((r) => ({ ...r, grade: 'public' as const }))}
                reposts={feed.reposts.map((r) => ({ ...r, grade: 'public' as const }))}
                choices={config.reactionChoices}
                onEngage={() => void react(config.defaultReaction)}
                onChoose={(emoji) => void react(emoji)}
                ariaLabel="react"
              />
              {/* Mobile: relay/route info folds behind this caret at the
                  right of the reactions; desktop shows the pills inline. */}
              {(foundOnRelays?.length ?? 0) > 0 && (
                <button
                  type="button"
                  aria-label="note relays"
                  onClick={() => setMetaOpen((open) => !open)}
                  className="text-muted-foreground hover:text-foreground inline-flex h-11 cursor-pointer items-center justify-end pl-1.5 pr-0 md:hidden"
                >
                  {/* size-6, one over the solid icons: a stroked chevron
                      renders lighter, so this reads the same. */}
                  <ChevronDown className={cn('size-6 transition-transform', metaOpen && 'rotate-180')} />
                </button>
              )}
            </div>
          )}
          {children}
          {(foundOnRelays?.length ?? 0) > 0 && !isPrivate ? (
            <>
              <div className="hidden md:block">
                <NoteMeta foundOn={foundOnRelays} route={route ?? servedRoute} client={clientTag} />
              </div>
              {metaOpen && (
                <div className="pt-1 md:hidden">
                  <NoteMeta foundOn={foundOnRelays} route={route ?? servedRoute} client={clientTag} />
                </div>
              )}
            </>
          ) : (
            <NoteMeta foundOn={foundOnRelays} route={route ?? servedRoute} client={clientTag} />
          )}
        </div>
      </CardContent>
      {broadcastDialog}

      {openMedia !== null && media[openMedia] && (
        <Lightbox
          urls={media}
          index={openMedia}
          onIndex={setOpenMedia}
          onClose={() => setOpenMedia(null)}
          alt={altText}
          grade={isPrivate ? 'private' : 'public'}
        />
      )}
      {/* No wrapper means the item is public, so event is signed. */}
      <EventInfoDialog event={wrapper ?? (event as NostrEvent)} foundOn={foundOn} replyCek={replyCek} open={infoOpen} onOpenChange={setInfoOpen} />
    </Card>
  );
};

/** Memoized: a note re-renders only when its own inputs change — the
 * event, its provenance, or a handler — never because a sibling in the
 * feed or the page around it did. */
export const Note = memo(NoteImpl);

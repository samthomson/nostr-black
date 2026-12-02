import { memo, useMemo, useState } from 'react';
import type { NostrEvent } from '@nostrify/nostrify';
import { nip19 } from 'nostr-tools';
import { Note, ReplyCount } from '@/components/Note';
import { Lightbox } from '@/components/Lightbox';
import { PrivateMedia, PrivateMediaCarousel } from '@/components/PrivateMedia';
import { decryptedUrlOf } from '@/components/privateMediaCache';
import { Composer } from '@/components/Composer';
import { EngagementCount, type EngagementRow } from '@/components/EngagementDialog';
import { reactionsTo, type Conversation } from '@/lib/feedEncryptionRead';
import { useAppContext } from '@/hooks/useAppContext';
import { useAttachments } from '@/hooks/useAttachments';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { usePrivateImagePrep, type StagedImage } from '@/hooks/usePrivateImagePrep';
import { mediaImagesOf } from '@/lib/fileMessage';
import { Heart } from 'lucide-react';
import { useProvenance } from '@/data/hooks/useProvenance';
import type { OpenedNote, Rumor } from '@/lib/feedEncryption';
import type { OpenedReply } from '@/lib/feedEncryptionRead';
import { EditHistoryDialog } from '@/components/EditHistoryDialog';
import { cn } from '@/lib/utils';

/**
 * One decrypted item in the standard Note chrome. Provenance and the info
 * dialog point at the wrapper — the event relays actually hold. Media
 * tags on the item's rumor render as decrypted images under the body.
 */
const PrivateItemImpl = ({
  rumor,
  wrapper,
  replyCek,
  conversation,
  versions,
  replyCount,
  noteHref,
  onOpen,
  anchored,
  pending = false,
  onReact,
  onEdit,
  onDelete,
}: {
  rumor: Rumor;
  wrapper: NostrEvent;
  /** The conversation's reply CEK — it derives the image keys. */
  replyCek: Uint8Array;
  /** The whole conversation — reactions are addressed by rumor id. */
  conversation: Conversation;
  /** The item's full version chain, oldest first, the rendered rumor last. */
  versions?: readonly Rumor[];
  /** Present on the root post in the feed: routes to the thread page. */
  replyCount?: number;
  noteHref?: string;
  /** Column system: opens the next pane instead of routing. */
  onOpen?: () => void;
  /** Lit ring when the pane to the right pertains to this item. */
  anchored?: boolean;
  /** Counts render their loading state until the conversation arrives. */
  pending?: boolean;
  /** Present when reacting is available: broadcast a private reaction. */
  onReact?: (target: Rumor, emoji: string) => void;
  /** Present when the item is editable: publish a revision. */
  onEdit?: (content: string) => void;
  onDelete?: () => void;
}) => {
  const { foundOn, route } = useProvenance(wrapper.id);
  const { user } = useCurrentUser();
  const { config } = useAppContext();
  const reactions = useMemo(() => reactionsTo(conversation, rumor.id), [conversation, rumor.id]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [openMedia, setOpenMedia] = useState<number | null>(null);
  const chain = versions ?? [];
  const edited = chain.length > 1;
  const openHistory = useMemo(
    () => (edited ? () => setHistoryOpen(true) : undefined),
    [edited],
  );
  const images = useMemo(() => mediaImagesOf(rumor), [rumor]);
  // The lightbox set: this item's images that have decrypted this
  // session, in tag order — read at render, NOT memoized: the decrypt
  // cache mutates outside React. Under memo the item no longer re-renders
  // when a decrypt lands, so the open handlers resolve against the live
  // cache at click time instead of trusting this render-time list.
  const decryptedImages = images
    .map((image) => decryptedUrlOf(image.x))
    .filter((u): u is string => !!u);

  /** The lightbox index for a url, resolved against the live decrypt
   * cache at click time — the render-time list above can lag a decrypt
   * that landed after this item last rendered. */
  const openMediaAt = (blobUrl: string): void => {
    const live = images
      .map((image) => decryptedUrlOf(image.x))
      .filter((u): u is string => !!u);
    // Unreachable unless the cache dropped the url between rendering it
    // inline and this click; the inline image stays visible either way.
    const index = live.indexOf(blobUrl);
    if (index !== -1) setOpenMedia(index);
  };

  return (
    <>
      <Note
        event={rumor}
        wrapper={wrapper}
        foundOn={foundOn}
        route={route}
        replyCek={replyCek}
        onOpen={onOpen}
        anchored={anchored}
        onEdit={onEdit}
        onDelete={onDelete}
        edited={edited}
        onEditHistory={openHistory}
      >
        {(() => {
          if (images.length === 0) return null;
          if (images.length === 1) {
            return (
              <div className="space-y-1 pt-1">
                <PrivateMedia
                  image={images[0]!}
                  onOpen={openMediaAt}
                />
              </div>
            );
          }
          return (
            <PrivateMediaCarousel
              images={images}
              onOpen={(index) => {
                const image = images[index];
                const url = image && decryptedUrlOf(image.x);
                if (url) openMediaAt(url);
              }}
            />
          );
        })()}
        {/* Deliberate divergence from the public counts row: no repost.
            A public kind 6 would leak the sealed rumor, and "reposting"
            privately means re-wrapping for another connection — a share
            feature, not a count. Replies and reactions only. */}
        <div className="text-muted-foreground flex items-center gap-4 pt-1 text-sm">
          {noteHref !== undefined && (
            <ReplyCount
              replies={replyCount ?? 0}
              pending={pending}
              capped={false}
              href={noteHref}
            />
          )}
          <EngagementCount
            icon={<Heart className={cn('size-4', !!user && reactions.some((r) => r.pubkey === user.pubkey) && 'fill-current')} />}
            count={reactions.length}
            capped={false}
            pending={pending}
            mine={!!user && reactions.some((r) => r.pubkey === user.pubkey)}
            tab="reactions"
            reactions={reactions.map((r) => ({ ...r, grade: 'private' as const })) as readonly EngagementRow[]}
            reposts={[]}
            choices={config.reactionChoices}
            onEngage={() => onReact?.(rumor, config.defaultReaction)}
            onChoose={(emoji) => onReact?.(rumor, emoji)}
            ariaLabel="react"
          />
        </div>
      </Note>
      {openMedia !== null && decryptedImages[openMedia] && (
        <Lightbox
          urls={decryptedImages}
          index={openMedia}
          onIndex={setOpenMedia}
          onClose={() => setOpenMedia(null)}
          alt="decrypted image"
          grade="private"
        />
      )}
      {edited && (
        <EditHistoryDialog versions={chain} open={historyOpen} onOpenChange={setHistoryOpen} />
      )}
    </>
  );
};

/** Memoized: the item re-renders only when its note, conversation, or a
 * handler actually changes — not when the page around the list does. */
export const PrivateItem = memo(PrivateItemImpl);

export const ReplyComposer = ({
  parent,
  onReply,
}: {
  parent: OpenedNote;
  onReply: (parent: OpenedNote, content: string, media?: readonly StagedImage[], previews?: readonly string[]) => void;
}) => {
  const [draft, setDraft] = useState('');
  const { attachments, addFiles, remove: removeAttachment, clear } = useAttachments();
  const prepImages = usePrivateImagePrep();
  const [prepping, setPrepping] = useState(false);
  const [prepError, setPrepError] = useState<string | null>(null);

  // Submit encrypts the staged images under the conversation's reply
  // CEK — local, fast — then hands the reply to the broadcast flow: the
  // ciphertext leaves only when the modal confirms. A prep failure
  // stays on screen; the staged files are never dropped silently.
  const submit = () => {
    const content = draft.trim();
    if ((!content && attachments.length === 0) || prepping) return;
    setPrepError(null);
    setPrepping(true);
    void (async () => {
      try {
        const media = attachments.length > 0
          ? await prepImages(parent.replyCek, attachments.map((a) => a.file))
          : [];
        onReply(parent, content, media, attachments.map((a) => a.previewUrl));
        setDraft('');
        clear();
      } catch (e) {
        setPrepError(e instanceof Error ? e.message : String(e));
      } finally {
        setPrepping(false);
      }
    })();
  };

  return (
    <>
      <Composer
        value={draft}
        onChange={setDraft}
        onSubmit={submit}
        busy={prepping}
        variant="reply"
        grade="private"
        attachments={attachments}
        onAddFiles={addFiles}
        onRemoveAttachment={removeAttachment}
      />
      {prepError && (
        <p className="text-red-500 px-1 pt-1 text-xs">prep failed: {prepError}</p>
      )}
    </>
  );
};

/** One indented reply: its derivations (version chain, the note/conversation
 * bindings for open/react/edit) are memoized so the reply list holds still
 * while anything above it re-renders. */
const SealedReply = memo(function SealedReply({
  note,
  reply,
  conversation,
  pending,
  anchored,
  onOpenReply,
  onReact,
  onEditReply,
}: {
  note: OpenedNote;
  reply: OpenedReply;
  conversation: Conversation;
  pending?: boolean;
  anchored?: boolean;
  onOpenReply?: (reply: OpenedReply) => void;
  onReact?: (parent: OpenedNote, target: Rumor, conversation: Conversation, emoji: string) => void;
  onEditReply?: (parent: OpenedNote, reply: OpenedReply, content: string) => void;
}) {
  const versions = useMemo(
    () => [...(reply.history?.map((h) => h.rumor) ?? []), reply.rumor],
    [reply],
  );
  const openReply = useMemo(
    () => (onOpenReply ? () => onOpenReply(reply) : undefined),
    [onOpenReply, reply],
  );
  const reactTo = useMemo(
    () => (onReact ? (target: Rumor, emoji: string) => onReact(note, target, conversation, emoji) : undefined),
    [onReact, note, conversation],
  );
  const editReplyContent = useMemo(
    () => (onEditReply ? (content: string) => onEditReply(note, reply, content) : undefined),
    [onEditReply, note, reply],
  );
  return (
    <div className="space-y-3">
      <PrivateItem
        rumor={reply.rumor}
        wrapper={reply.wrapper}
        replyCek={note.replyCek}
        conversation={conversation}
        versions={versions}
        pending={pending}
        anchored={anchored}
        onOpen={openReply}
        onReact={reactTo}
        onEdit={editReplyContent}
      />
    </div>
  );
});

/**
 * The sealed replies of one note plus its composer — the exact list the
 * thread page indents under the root and the panes show on their own,
 * so their wiring (history chains, reactions, edits) exists once.
 * `onOpenReply`/`anchorId` are column extras: absent on the thread page.
 */
export const SealedReplies = ({
  note,
  replies,
  conversation,
  pending,
  onReply,
  onReact,
  onEditReply,
  anchorId,
  onOpenReply,
}: {
  note: OpenedNote;
  replies: readonly OpenedReply[];
  conversation: Conversation;
  /** Counts show their loading state until the conversation arrives. */
  pending?: boolean;
  onReply: (parent: OpenedNote, content: string, media?: readonly StagedImage[], previews?: readonly string[]) => void;
  onReact?: (parent: OpenedNote, target: Rumor, conversation: Conversation, emoji: string) => void;
  onEditReply?: (parent: OpenedNote, reply: OpenedReply, content: string) => void;
  anchorId?: string;
  onOpenReply?: (reply: OpenedReply) => void;
}) => (
  <>
    {replies.map((reply) => (
      <SealedReply
        key={reply.wrapper.id}
        note={note}
        reply={reply}
        conversation={conversation}
        pending={pending}
        anchored={anchorId !== undefined ? anchorId === reply.rumor.id : undefined}
        onOpenReply={onOpenReply}
        onReact={onReact}
        onEditReply={onEditReply}
      />
    ))}
    <ReplyComposer parent={note} onReply={onReply} />
  </>
);

/**
 * One private post, behaving exactly like a public one: in the feed it
 * shows just the note with a reply count that routes to its thread page;
 * opened (the thread page), the replies indent under it thread-style and
 * the reply composer appears. Every item — post or reply — renders
 * through the same Note component the public feed uses, its media tags
 * as decrypted images under the body.
 */
const PrivateNoteImpl = ({
  note,
  history,
  replies,
  conversation,
  open,
  pending,
  onReply,
  onReact,
  onEdit,
  onEditReply,
  onDelete,
}: {
  note: OpenedNote;
  history: readonly OpenedNote[];
  replies: readonly OpenedReply[];
  /** The conversation's reactions, addressed at the note or any reply. */
  conversation: Conversation;
  /** Thread mode: replies and composer are rendered. */
  open: boolean;
  /** Counts show their loading state until the conversation arrives. */
  pending?: boolean;
  onReply: (parent: OpenedNote, content: string, media?: readonly StagedImage[], previews?: readonly string[]) => void;
  onReact?: (parent: OpenedNote, target: Rumor, conversation: Conversation, emoji: string) => void;
  onEdit?: (parent: OpenedNote, content: string) => void;
  onEditReply?: (parent: OpenedNote, reply: OpenedReply, content: string) => void;
  onDelete?: (parent: OpenedNote, history: readonly OpenedNote[]) => void;
}) => {
  // Stable bindings: the handlers handed to the memoized item below keep
  // their identity across re-renders, and the conversation rides along
  // here — callers pass the raw action, this component owns the binding.
  const versions = useMemo(() => history.map((h) => h.rumor), [history]);
  const reactTo = useMemo(
    () => (onReact ? (target: Rumor, emoji: string) => onReact(note, target, conversation, emoji) : undefined),
    [onReact, note, conversation],
  );
  const editContent = useMemo(
    () => (onEdit ? (content: string) => onEdit(note, content) : undefined),
    [onEdit, note],
  );
  const removeNote = useMemo(
    () => (onDelete ? () => onDelete(note, history) : undefined),
    [onDelete, note, history],
  );
  return (
    <div className="space-y-3">
      <PrivateItem
        rumor={note.rumor}
        wrapper={note.wrapper}
        replyCek={note.replyCek}
        conversation={conversation}
        versions={versions}
        replyCount={replies.length}
        noteHref={open ? undefined : `/private-feed/${nip19.neventEncode({ id: note.rumor.id, author: note.rumor.pubkey, relays: [] })}`}
        pending={pending}
        onReact={reactTo}
        onEdit={editContent}
        onDelete={removeNote}
      />
      {open && (
        <div className="space-y-3 border-l pl-3">
          <SealedReplies
            note={note}
            replies={replies}
            conversation={conversation}
            pending={pending}
            onReply={onReply}
            onReact={onReact}
            onEditReply={onEditReply}
          />
        </div>
      )}
    </div>
  );
};

/** Memoized list item: re-renders only when its post data or handlers
 * change — typing in the page composer stops at the page boundary. */
export const PrivateNote = memo(PrivateNoteImpl);

import type { Feed, FeedEntry, UserPrompt } from "./contract.js";

/**
 * The id prefix bb gives the user row it draws the moment a message is sent,
 * before the server has stored it. The server row that replaces it has a new id.
 */
export const OPTIMISTIC_ID_PREFIX = "optimistic-user-";

/** One user-role message as bb's live conversation outline reports it. */
export interface OutlinePrompt {
  id: string;
  /** The start of the text, whitespace collapsed, at most 200 characters. */
  preview: string;
  senderThreadId: string | null;
  attachmentSummary: { imageCount: number; fileCount: number } | null;
}

/** A feed entry as drawn: a stable React key, and whether it is still waiting for the server's copy. */
export type ShownEntry = FeedEntry & { key: string; pending: boolean };

/**
 * What the reconciler carries between renders. `keys` maps a row id to the key
 * it is drawn under, so a bubble keeps its DOM node when bb swaps its optimistic
 * row for the server row. `firstSeen` orders a pending bubble among the feed's
 * entries until the server's copy, with its own time, arrives.
 */
export interface PendingState {
  keys: ReadonlyMap<string, string>;
  firstSeen: ReadonlyMap<string, number>;
  /** Optimistic rows in the last outline, by id, with their previews. */
  optimistic: ReadonlyMap<string, string>;
}

export const EMPTY_PENDING: PendingState = { keys: new Map(), firstSeen: new Map(), optimistic: new Map() };

/** The outline preview stops at 200 characters; mark a cut one so it does not read as the whole message. */
const PREVIEW_LIMIT = 200;

function pendingPrompt(item: OutlinePrompt, createdAt: number): UserPrompt {
  const attachments = item.attachmentSummary === null ? 0 : item.attachmentSummary.imageCount + item.attachmentSummary.fileCount;
  const text = item.preview.length >= PREVIEW_LIMIT - 1 ? `${item.preview}…` : item.preview;
  return { id: item.id, createdAt, text, attachments };
}

function entryId(entry: FeedEntry): string {
  return entry.type === "user" ? entry.prompt.id : entry.message.id;
}

function entryTime(entry: FeedEntry): number {
  return entry.type === "user" ? entry.prompt.createdAt : entry.message.createdAt;
}

/**
 * The feed to draw: the server's entries plus the user's own messages bb
 * already shows but the server feed does not have yet.
 *
 * A message is drawn at once when bb draws its optimistic row. When bb swaps
 * that row for the stored one (a new id, the same text), the stored row takes
 * over the optimistic row's key and time, so the bubble neither blinks nor
 * moves; when the server feed then includes it, the server's copy replaces it
 * under the same key. Rows the server feed already placed or left out
 * (`otherUserIds`) are never drawn twice, and a stored row bb did not draw
 * optimistically first (one another thread or bb sent) waits for the server
 * feed, which knows who sent it.
 */
export function reconcileFeed(feed: Feed, outline: readonly OutlinePrompt[], previous: PendingState, now: number): { entries: ShownEntry[]; state: PendingState } {
  const known = new Set<string>(feed.otherUserIds);
  for (const entry of feed.entries) if (entry.type === "user") known.add(entry.prompt.id);
  const inOutline = new Set(outline.map((item) => item.id));
  // Optimistic rows bb has since replaced, oldest first, waiting to hand their key on.
  const vanished = [...previous.optimistic].filter(([id]) => !inOutline.has(id));
  const keys = new Map<string, string>();
  const firstSeen = new Map<string, number>();
  const optimistic = new Map<string, string>();
  const pending: ShownEntry[] = [];

  for (const item of outline) {
    const isOptimistic = item.id.startsWith(OPTIMISTIC_ID_PREFIX);
    if (isOptimistic) optimistic.set(item.id, item.preview);
    if (item.senderThreadId !== null) continue;
    let key = previous.keys.get(item.id);
    let seen = previous.firstSeen.get(item.id);
    if (key === undefined && !isOptimistic) {
      const match = vanished.findIndex(([, preview]) => preview === item.preview);
      if (match !== -1) {
        const [optimisticId] = vanished.splice(match, 1)[0]!;
        key = previous.keys.get(optimisticId) ?? optimisticId;
        seen = previous.firstSeen.get(optimisticId);
      }
    }
    if (key === undefined && !isOptimistic) continue;
    key ??= item.id;
    seen ??= now;
    keys.set(item.id, key);
    if (known.has(item.id)) continue;
    firstSeen.set(item.id, seen);
    pending.push({ type: "user", prompt: pendingPrompt(item, seen), key, pending: true });
  }

  const shown: ShownEntry[] = feed.entries.map((entry) => ({ ...entry, key: keys.get(entryId(entry)) ?? entryId(entry), pending: false }));
  // Pending bubbles go in by the time they were first seen, after server
  // entries of the same time; the sort is stable, so equal times keep order.
  const merged = [...shown, ...pending].sort((a, b) => entryTime(a) - entryTime(b));
  return { entries: merged, state: { keys, firstSeen, optimistic } };
}

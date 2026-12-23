import type { FeedEntry, UserMessage, UserPrompt } from "./contract.js";

/** The user's most recent prompts the feed reads; older ones are left out. */
export const MAX_PROMPTS = 100;
/** Entries a feed returns, newest kept. */
export const MAX_ENTRIES = 300;
/**
 * Unknown user-role messages one feed call reads before it answers; the rest
 * are read in the background. Bounds the bb calls a feed makes.
 */
export const READS_PER_FEED = 8;
const READ_CONCURRENCY = 4;

const keyOf = (item: OutlineItem) => `${item.id}@${item.messageSeq}`;

export interface OutlineItem {
  id: string;
  messageSeq: number;
}

/** The fields of a full thread message the feed reads. */
export interface ConversationMessage {
  id: string;
  role: "user" | "assistant";
  createdAt: number;
  text: string;
  initiator: "user" | "agent" | "system" | null;
  senderThreadId: string | null;
  attachments: number;
}

export interface FeedSource {
  /** The thread's user-role messages, oldest first. */
  userOutline(threadId: string): Promise<OutlineItem[]>;
  message(threadId: string, seq: number): Promise<ConversationMessage | null>;
}

/** Only what the user typed: not messages from other threads, the system, or an agent. */
export function promptOf(message: ConversationMessage): UserPrompt | null {
  if (message.role !== "user" || message.initiator !== "user" || message.senderThreadId !== null) return null;
  return { id: message.id, createdAt: message.createdAt, text: message.text, attachments: message.attachments };
}

export function mergeFeed(prompts: readonly UserPrompt[], messages: readonly UserMessage[]): { entries: FeedEntry[]; truncated: boolean } {
  const entries: FeedEntry[] = [
    ...prompts.map((prompt): FeedEntry => ({ type: "user", prompt })),
    ...messages.map((message): FeedEntry => ({ type: "message", message })),
  ];
  const at = (entry: FeedEntry) => (entry.type === "user" ? entry.prompt.createdAt : entry.message.createdAt);
  entries.sort((a, b) => at(a) - at(b));
  const truncated = entries.length > MAX_ENTRIES;
  return { entries: truncated ? entries.slice(-MAX_ENTRIES) : entries, truncated };
}

/**
 * What the reader knows per thread: each read user-role message under
 * `id@seq`, as the prompt it is, or null for one the user did not type.
 */
export type PromptIndex = Record<string, UserPrompt | null>;

export interface PromptIndexStore {
  load(threadId: string): Promise<PromptIndex | null>;
  save(threadId: string, index: PromptIndex): Promise<void>;
}

export interface PromptReaderOptions {
  /** Called once a background fill has read every message a feed left unread. */
  filled?: (threadId: string) => void;
  /** A background read that failed; the fill stops and the next feed starts another. */
  failed?: (threadId: string, error: unknown) => void;
}

/**
 * Reads the user's prompts for feeds. Each user-role message is read once and
 * kept in a persistent index, keyed by id and sequence, because sent messages
 * do not change; an edited message gets a new sequence and is read again.
 *
 * A feed reads at most `READS_PER_FEED` unknown messages, newest first, so it
 * answers quickly however long the thread is. The rest are read in the
 * background, and `filled` says when the feed has them all. Until then they
 * are listed with the other user-role ids, so the app does not draw a worker's
 * message as the user's.
 */
export function createPromptReader(source: FeedSource, store: PromptIndexStore, options: PromptReaderOptions = {}) {
  const cache = new Map<string, Map<string, UserPrompt | null>>();
  const filling = new Map<string, Promise<void>>();

  async function known(threadId: string): Promise<Map<string, UserPrompt | null>> {
    const cached = cache.get(threadId);
    if (cached !== undefined) return cached;
    const loaded = new Map(Object.entries((await store.load(threadId)) ?? {}));
    // Another call may have filled the cache while the index loaded.
    const raced = cache.get(threadId);
    if (raced !== undefined) return raced;
    cache.set(threadId, loaded);
    return loaded;
  }

  async function read(threadId: string, entries: Map<string, UserPrompt | null>, items: readonly OutlineItem[]): Promise<void> {
    for (let start = 0; start < items.length; start += READ_CONCURRENCY) {
      const batch = items.slice(start, start + READ_CONCURRENCY);
      const messages = await Promise.all(batch.map((item) => source.message(threadId, item.messageSeq)));
      batch.forEach((item, index) => {
        const message = messages[index];
        entries.set(keyOf(item), message == null ? null : promptOf(message));
      });
    }
  }

  const save = (threadId: string, entries: Map<string, UserPrompt | null>) => store.save(threadId, Object.fromEntries(entries));

  function fill(threadId: string, entries: Map<string, UserPrompt | null>, items: readonly OutlineItem[]): void {
    if (filling.has(threadId)) return;
    const run = (async () => {
      // Start after the feed that asked for it has answered, so its reads do not slow that answer.
      await new Promise((resolve) => setTimeout(resolve, 0));
      try {
        await read(threadId, entries, items);
        await save(threadId, entries);
        options.filled?.(threadId);
      } catch (error) {
        options.failed?.(threadId, error);
      } finally {
        filling.delete(threadId);
      }
    })();
    filling.set(threadId, run);
  }

  async function prompts(threadId: string): Promise<{ prompts: UserPrompt[]; otherIds: string[]; truncated: boolean }> {
    const [outline, entries] = await Promise.all([source.userOutline(threadId), known(threadId)]);
    const recent = outline.slice(-MAX_PROMPTS);
    const wanted = new Set(recent.map(keyOf));
    let pruned = false;
    for (const key of entries.keys()) {
      if (wanted.has(key)) continue;
      entries.delete(key);
      pruned = true;
    }
    const missing = recent.filter((item) => !entries.has(keyOf(item))).reverse();
    const now = missing.slice(0, READS_PER_FEED);
    const later = missing.slice(READS_PER_FEED);
    if (now.length > 0) await read(threadId, entries, now);
    if (now.length > 0 || pruned) await save(threadId, entries);
    if (later.length > 0) fill(threadId, entries, later);
    const result: UserPrompt[] = [];
    const otherIds: string[] = [];
    for (const item of recent) {
      const prompt = entries.get(keyOf(item));
      if (prompt) result.push(prompt);
      else otherIds.push(item.id);
    }
    return { prompts: result, otherIds, truncated: outline.length > recent.length };
  }

  return {
    prompts,
    /** The background fill running for a thread, if any; for tests. */
    filling: (threadId: string) => filling.get(threadId) ?? null,
    forget(threadId: string) {
      cache.delete(threadId);
    },
  };
}

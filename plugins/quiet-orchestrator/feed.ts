import type { FeedEntry, UserMessage, UserPrompt } from "./contract.js";

/** The user's most recent prompts the feed reads; older ones are left out. */
export const MAX_PROMPTS = 100;
/** Entries a feed returns, newest kept. */
export const MAX_ENTRIES = 300;
const READ_CONCURRENCY = 4;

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
 * Reads the user's prompts for feeds. Each message is read once and kept, keyed
 * by id and sequence, because sent messages do not change; an edited message
 * gets a new sequence and is read again.
 */
export function createPromptReader(source: FeedSource) {
  const cache = new Map<string, Map<string, UserPrompt | null>>();

  async function prompts(threadId: string): Promise<{ prompts: UserPrompt[]; otherIds: string[]; truncated: boolean }> {
    const outline = await source.userOutline(threadId);
    const recent = outline.slice(-MAX_PROMPTS);
    const known = cache.get(threadId) ?? new Map<string, UserPrompt | null>();
    const keyOf = (item: OutlineItem) => `${item.id}@${item.messageSeq}`;
    const missing = recent.filter((item) => !known.has(keyOf(item)));
    for (let start = 0; start < missing.length; start += READ_CONCURRENCY) {
      const batch = missing.slice(start, start + READ_CONCURRENCY);
      const read = await Promise.all(batch.map((item) => source.message(threadId, item.messageSeq)));
      batch.forEach((item, index) => {
        const message = read[index];
        known.set(keyOf(item), message == null ? null : promptOf(message));
      });
    }
    const wanted = new Set(recent.map(keyOf));
    for (const key of known.keys()) if (!wanted.has(key)) known.delete(key);
    cache.set(threadId, known);
    const result = recent.map((item) => known.get(keyOf(item)) ?? null).filter((prompt) => prompt !== null);
    const otherIds = recent.filter((item) => known.get(keyOf(item)) === null).map((item) => item.id);
    return { prompts: result, otherIds, truncated: outline.length > recent.length };
  }

  return {
    prompts,
    forget(threadId: string) {
      cache.delete(threadId);
    },
  };
}

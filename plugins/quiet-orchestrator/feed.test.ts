import { describe, expect, it } from "vitest";
import type { UserMessage } from "./contract.js";
import { MAX_ENTRIES, MAX_PROMPTS, READS_PER_FEED, createPromptReader, mergeFeed, promptOf, type ConversationMessage, type OutlineItem, type PromptIndex } from "./feed.js";

function message(overrides: Partial<ConversationMessage> & { id: string }): ConversationMessage {
  return { role: "user", createdAt: 1, text: overrides.id, initiator: "user", senderThreadId: null, attachments: 0, ...overrides };
}

describe("promptOf", () => {
  it("keeps only what the user typed", () => {
    expect(promptOf(message({ id: "m1", createdAt: 5, attachments: 2 }))).toEqual({ id: "m1", createdAt: 5, text: "m1", attachments: 2 });
    expect(promptOf(message({ id: "m2", initiator: "agent", senderThreadId: "thr_worker" }))).toBeNull();
    expect(promptOf(message({ id: "m3", senderThreadId: "thr_worker" }))).toBeNull();
    expect(promptOf(message({ id: "m4", initiator: "system" }))).toBeNull();
    expect(promptOf(message({ id: "m5", role: "assistant", initiator: null }))).toBeNull();
  });
});

describe("mergeFeed", () => {
  const sent = (id: string, createdAt: number): UserMessage => ({ id, threadId: "thr_1", createdAt, kind: "markdown", text: id });

  it("interleaves prompts and sent messages by time", () => {
    const { entries, truncated } = mergeFeed(
      [
        { id: "p1", createdAt: 1, text: "go", attachments: 0 },
        { id: "p2", createdAt: 5, text: "and?", attachments: 0 },
      ],
      [sent("s1", 3), sent("s2", 7)],
    );
    expect(entries.map((entry) => (entry.type === "user" ? entry.prompt.id : entry.message.id))).toEqual(["p1", "s1", "p2", "s2"]);
    expect(truncated).toBe(false);
  });

  it("keeps the newest entries when there are too many", () => {
    const messages = Array.from({ length: MAX_ENTRIES + 5 }, (_, index) => sent(`s${index}`, index));
    const { entries, truncated } = mergeFeed([], messages);
    expect(entries).toHaveLength(MAX_ENTRIES);
    expect(truncated).toBe(true);
    expect(entries[0]).toMatchObject({ message: { id: "s5" } });
  });
});

function memoryIndex() {
  const saved = new Map<string, PromptIndex>();
  return { saved, load: async (threadId: string) => structuredClone(saved.get(threadId) ?? null), save: async (threadId: string, index: PromptIndex) => void saved.set(threadId, structuredClone(index)) };
}

describe("createPromptReader", () => {
  function source(outline: OutlineItem[], messages: Record<number, ConversationMessage>) {
    const reads: number[] = [];
    return {
      reads,
      outline,
      source: {
        userOutline: async () => outline,
        message: async (_threadId: string, seq: number) => {
          reads.push(seq);
          return messages[seq] ?? null;
        },
      },
    };
  }

  it("reads each message once and filters out other threads' messages", async () => {
    const fake = source(
      [
        { id: "m1", messageSeq: 1 },
        { id: "m2", messageSeq: 4 },
      ],
      { 1: message({ id: "m1" }), 4: message({ id: "m2", initiator: "agent", senderThreadId: "thr_worker" }) },
    );
    const reader = createPromptReader(fake.source, memoryIndex());
    expect((await reader.prompts("thr_1")).prompts.map((prompt) => prompt.id)).toEqual(["m1"]);
    fake.outline.push({ id: "m3", messageSeq: 9 });
    const messages = { 9: message({ id: "m3" }) };
    fake.source.message = async (_threadId, seq) => {
      fake.reads.push(seq);
      return messages[seq as 9] ?? null;
    };
    expect((await reader.prompts("thr_1")).prompts.map((prompt) => prompt.id)).toEqual(["m1", "m3"]);
    expect(fake.reads).toEqual([4, 1, 9]);
  });

  it("reads an edited message again under its new sequence", async () => {
    const fake = source([{ id: "m1", messageSeq: 1 }], { 1: message({ id: "m1", text: "old" }), 7: message({ id: "m1", text: "new" }) });
    const reader = createPromptReader(fake.source, memoryIndex());
    await reader.prompts("thr_1");
    fake.outline[0] = { id: "m1", messageSeq: 7 };
    expect((await reader.prompts("thr_1")).prompts[0]?.text).toBe("new");
  });

  it("reads only the most recent prompts and says older ones were left out", async () => {
    const outline = Array.from({ length: MAX_PROMPTS + 3 }, (_, index) => ({ id: `m${index}`, messageSeq: index }));
    const fake = source(outline, Object.fromEntries(outline.map((item) => [item.messageSeq, message({ id: item.id })])));
    const reader = createPromptReader(fake.source, memoryIndex());
    await reader.prompts("thr_1");
    await reader.filling("thr_1");
    const { prompts, truncated } = await reader.prompts("thr_1");
    expect(prompts).toHaveLength(MAX_PROMPTS);
    expect(prompts[0]?.id).toBe("m3");
    expect(truncated).toBe(true);
    expect(fake.reads).not.toContain(0);
  });

  it("answers after a bounded number of reads however long the thread is, and reads the rest in the background", async () => {
    const outline = Array.from({ length: 5_000 }, (_, index) => ({ id: `m${index}`, messageSeq: index }));
    const fake = source(outline, Object.fromEntries(outline.map((item) => [item.messageSeq, message({ id: item.id, createdAt: item.messageSeq })])));
    const filled: string[] = [];
    const reader = createPromptReader(fake.source, memoryIndex(), { filled: (threadId) => filled.push(threadId) });
    const first = await reader.prompts("thr_1");
    expect(fake.reads.length).toBeLessThanOrEqual(READS_PER_FEED);
    expect(fake.reads[0]).toBe(4_999);
    expect(first.prompts.map((prompt) => prompt.id)).toEqual(Array.from({ length: READS_PER_FEED }, (_, index) => `m${5_000 - READS_PER_FEED + index}`));
    // Unread rows are held back as not the user's until the fill reads them.
    expect(first.otherIds).toHaveLength(MAX_PROMPTS - READS_PER_FEED);
    await reader.filling("thr_1");
    expect(filled).toEqual(["thr_1"]);
    expect(fake.reads).toHaveLength(MAX_PROMPTS);
    const second = await reader.prompts("thr_1");
    expect(second.prompts).toHaveLength(MAX_PROMPTS);
    expect(second.otherIds).toEqual([]);
    expect(fake.reads).toHaveLength(MAX_PROMPTS);
  });

  it("keeps what it read across restarts in the index store", async () => {
    const outline = Array.from({ length: 20 }, (_, index) => ({ id: `m${index}`, messageSeq: index }));
    const fake = source(outline, Object.fromEntries(outline.map((item) => [item.messageSeq, message({ id: item.id })])));
    const index = memoryIndex();
    const first = createPromptReader(fake.source, index);
    await first.prompts("thr_1");
    await first.filling("thr_1");
    const reads = fake.reads.length;
    const restarted = createPromptReader(fake.source, index);
    expect((await restarted.prompts("thr_1")).prompts).toHaveLength(20);
    expect(fake.reads).toHaveLength(reads);
  });

  it("drops entries for messages that left the recent window from the index", async () => {
    const fake = source([{ id: "m1", messageSeq: 1 }], { 1: message({ id: "m1", text: "old" }), 7: message({ id: "m1", text: "new" }) });
    const index = memoryIndex();
    const reader = createPromptReader(fake.source, index);
    await reader.prompts("thr_1");
    fake.outline[0] = { id: "m1", messageSeq: 7 };
    await reader.prompts("thr_1");
    expect(Object.keys(index.saved.get("thr_1") ?? {})).toEqual(["m1@7"]);
  });
});

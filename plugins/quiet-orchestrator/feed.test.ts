import { describe, expect, it } from "vitest";
import type { UserMessage } from "./contract.js";
import { MAX_ENTRIES, MAX_PROMPTS, createPromptReader, mergeFeed, promptOf, type ConversationMessage, type OutlineItem } from "./feed.js";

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
    const reader = createPromptReader(fake.source);
    expect((await reader.prompts("thr_1")).prompts.map((prompt) => prompt.id)).toEqual(["m1"]);
    fake.outline.push({ id: "m3", messageSeq: 9 });
    const messages = { 9: message({ id: "m3" }) };
    fake.source.message = async (_threadId, seq) => {
      fake.reads.push(seq);
      return messages[seq as 9] ?? null;
    };
    expect((await reader.prompts("thr_1")).prompts.map((prompt) => prompt.id)).toEqual(["m1", "m3"]);
    expect(fake.reads).toEqual([1, 4, 9]);
  });

  it("reads an edited message again under its new sequence", async () => {
    const fake = source([{ id: "m1", messageSeq: 1 }], { 1: message({ id: "m1", text: "old" }), 7: message({ id: "m1", text: "new" }) });
    const reader = createPromptReader(fake.source);
    await reader.prompts("thr_1");
    fake.outline[0] = { id: "m1", messageSeq: 7 };
    expect((await reader.prompts("thr_1")).prompts[0]?.text).toBe("new");
  });

  it("reads only the most recent prompts and says older ones were left out", async () => {
    const outline = Array.from({ length: MAX_PROMPTS + 3 }, (_, index) => ({ id: `m${index}`, messageSeq: index }));
    const fake = source(outline, Object.fromEntries(outline.map((item) => [item.messageSeq, message({ id: item.id })])));
    const { prompts, truncated } = await createPromptReader(fake.source).prompts("thr_1");
    expect(prompts).toHaveLength(MAX_PROMPTS);
    expect(prompts[0]?.id).toBe("m3");
    expect(truncated).toBe(true);
    expect(fake.reads).not.toContain(0);
  });
});

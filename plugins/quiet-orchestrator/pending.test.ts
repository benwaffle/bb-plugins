import { describe, expect, it } from "vitest";
import type { Feed, FeedEntry, UserMessage } from "./contract.js";
import { EMPTY_PENDING, OPTIMISTIC_ID_PREFIX, reconcileFeed, type OutlinePrompt, type PendingState, type ShownEntry } from "./pending.js";

const OPTIMISTIC = `${OPTIMISTIC_ID_PREFIX}abc`;

function outline(id: string, preview: string, senderThreadId: string | null = null): OutlinePrompt {
  return { id, preview, senderThreadId, attachmentSummary: null };
}

function prompt(id: string, createdAt: number, text = id): FeedEntry {
  return { type: "user", prompt: { id, createdAt, text, attachments: 0 } };
}

function card(id: string, createdAt: number): FeedEntry {
  const message: UserMessage = { id, threadId: "thr_1", createdAt, kind: "markdown", text: id };
  return { type: "message", message };
}

function feed(entries: FeedEntry[], otherUserIds: string[] = []): Feed {
  return { threadId: "thr_1", quiet: true, entries, truncated: false, otherUserIds };
}

function describeEntries(entries: readonly ShownEntry[]): string[] {
  return entries.map((entry) => `${entry.pending ? "pending" : "server"}:${entry.type === "user" ? entry.prompt.text : entry.message.id}@${entry.key}`);
}

/** Runs the reconciler over successive renders, carrying its state like the app does. */
function renders() {
  let state: PendingState = EMPTY_PENDING;
  return (next: Feed, items: OutlinePrompt[], now: number) => {
    const result = reconcileFeed(next, items, state, now);
    state = result.state;
    return describeEntries(result.entries);
  };
}

describe("reconcileFeed", () => {
  it("draws a message the moment bb draws its optimistic row, after what came before", () => {
    const render = renders();
    const base = feed([prompt("m1", 100, "go"), card("qm_1", 200)]);
    expect(render(base, [outline("m1", "go"), outline(OPTIMISTIC, "and now?")], 300)).toEqual([
      "server:go@m1",
      "server:qm_1@qm_1",
      `pending:and now?@${OPTIMISTIC}`,
    ]);
  });

  it("keeps one bubble under one key from the optimistic row to the server's copy", () => {
    const render = renders();
    const base = feed([prompt("m1", 100, "go")]);
    expect(render(base, [outline("m1", "go"), outline(OPTIMISTIC, "and now?")], 300)).toEqual(["server:go@m1", `pending:and now?@${OPTIMISTIC}`]);
    // bb swaps its optimistic row for the stored one; the server feed has not read it yet.
    expect(render(base, [outline("m1", "go"), outline("m2", "and now?")], 320)).toEqual(["server:go@m1", `pending:and now?@${OPTIMISTIC}`]);
    // The server feed catches up: the same bubble, now the server's copy, under the same key.
    const caughtUp = feed([prompt("m1", 100, "go"), prompt("m2", 305, "and now?")]);
    expect(render(caughtUp, [outline("m1", "go"), outline("m2", "and now?")], 400)).toEqual(["server:go@m1", `server:and now?@${OPTIMISTIC}`]);
  });

  it("does not move a pending bubble when the agent's reply arrives before the server reads the prompt", () => {
    const render = renders();
    const items = [outline("m1", "go"), outline(OPTIMISTIC, "status?")];
    render(feed([prompt("m1", 100, "go")]), items, 300);
    expect(render(feed([prompt("m1", 100, "go"), card("qm_reply", 350)]), items, 360)).toEqual([
      "server:go@m1",
      `pending:status?@${OPTIMISTIC}`,
      "server:qm_reply@qm_reply",
    ]);
  });

  it("never draws a message twice once the server feed has it", () => {
    const render = renders();
    const items = [outline("m1", "go")];
    expect(render(feed([prompt("m1", 100, "go")]), items, 300)).toEqual(["server:go@m1"]);
  });

  it("leaves out rows another thread sent, and rows the server feed says the user did not type", () => {
    const render = renders();
    const items = [outline("m1", "go"), outline("m2", "worker report", "thr_worker"), outline("m3", "Answer to x: yes")];
    expect(render(feed([prompt("m1", 100, "go")], ["m2", "m3"]), items, 300)).toEqual(["server:go@m1"]);
  });

  it("waits for the server feed on a stored row bb did not draw optimistically first", () => {
    const render = renders();
    // A notice bb itself added mid-turn: only the server knows who sent it.
    expect(render(feed([prompt("m1", 100, "go")]), [outline("m1", "go"), outline("m9", "Background command finished")], 300)).toEqual(["server:go@m1"]);
  });

  it("hands each replaced optimistic row's key to the stored row with the same text", () => {
    const render = renders();
    const first = `${OPTIMISTIC_ID_PREFIX}1`;
    const second = `${OPTIMISTIC_ID_PREFIX}2`;
    const base = feed([]);
    render(base, [outline(first, "one"), outline(second, "two")], 100);
    // Two sends in one burst: each stored row takes the key of the optimistic row with its text.
    expect(render(base, [outline("m1", "one"), outline("m2", "two")], 120)).toEqual([`pending:one@${first}`, `pending:two@${second}`]);
    // Only one stored so far: it takes its own row's key, not the first one's.
    const render2 = renders();
    render2(base, [outline(first, "one"), outline(second, "two")], 100);
    expect(render2(base, [outline(first, "one"), outline("m2", "two")], 120)).toEqual([`pending:one@${first}`, `pending:two@${second}`]);
  });

  it("marks a preview the outline cut short", () => {
    const render = renders();
    const long = "x".repeat(200);
    expect(render(feed([]), [outline(OPTIMISTIC, long)], 1)[0]).toBe(`pending:${long}…@${OPTIMISTIC}`);
  });

  it("drops a pending bubble whose row bb removed, such as a send that failed", () => {
    const render = renders();
    render(feed([]), [outline(OPTIMISTIC, "lost")], 1);
    expect(render(feed([]), [], 2)).toEqual([]);
  });
});

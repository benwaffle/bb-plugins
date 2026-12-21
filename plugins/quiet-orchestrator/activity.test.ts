import { describe, expect, it } from "vitest";
import { MAX_NAMED_WORKERS, MAX_SUMMARY, itemLabel, sameActivity, summarizeActivity, type ActivityEvent, type ActivityItem } from "./activity.js";

function started(item: ActivityItem, turnId = "turn_2"): ActivityEvent {
  return { type: "item/started", turnId, item };
}

function completed(item: ActivityItem, turnId = "turn_2"): ActivityEvent {
  return { type: "item/completed", turnId, item };
}

const bash = (id: string, description?: string): ActivityItem => ({ type: "commandExecution", id, command: "sleep 15 && echo done", ...(description === undefined ? {} : { description }) });
const reply = (id: string, text: string): ActivityItem => ({ type: "agentMessage", id, text });

/** Newest first, as the server reads them. */
const newestFirst = (...events: ActivityEvent[]) => events.reverse();

describe("summarizeActivity while a turn runs", () => {
  it("names the command in flight by its description", () => {
    const events = newestFirst(started(bash("c1", "Step 1")), completed(bash("c1", "Step 1")), started(bash("c2", "Waiting through step 2 of 20")));
    expect(summarizeActivity({ active: true, events, workers: [] })).toEqual({ kind: "tool", text: "Waiting through step 2 of 20" });
  });

  it("falls back to the command when there is no description", () => {
    expect(summarizeActivity({ active: true, events: [started(bash("c1"))], workers: [] })).toEqual({ kind: "tool", text: "Running sleep 15 && echo done" });
  });

  it("shows the agent's latest reply line once its tools are done", () => {
    const events = newestFirst(
      started(bash("c1", "Step 1")),
      completed(bash("c1", "Step 1")),
      completed(reply("a1", "\n\n## Plan\n- **Next** I run the `tests`.\nThen more.")),
    );
    expect(summarizeActivity({ active: true, events, workers: [] })).toEqual({ kind: "reply", text: "Plan" });
  });

  it("prefers a reply newer than an unfinished item from earlier in the turn", () => {
    const task: ActivityItem = { type: "backgroundTask", id: "b1", description: "Watching the build" };
    const events = newestFirst(started(task), completed(reply("a1", "Build started; reading the logs meanwhile.")));
    expect(summarizeActivity({ active: true, events, workers: [] })).toEqual({ kind: "reply", text: "Build started; reading the logs meanwhile." });
  });

  it("prefers new work over an older reply", () => {
    const events = newestFirst(completed(reply("a1", "Running step 3 now.")), started(bash("c3", "Waiting through step 3 of 20")));
    expect(summarizeActivity({ active: true, events, workers: [] })).toEqual({ kind: "tool", text: "Waiting through step 3 of 20" });
  });

  it("ignores items left open by an earlier turn", () => {
    const events = newestFirst(started(bash("old", "Left over"), "turn_1"), completed(reply("a1", "Starting over."), "turn_2"));
    expect(summarizeActivity({ active: true, events, workers: [] })).toEqual({ kind: "reply", text: "Starting over." });
    expect(summarizeActivity({ active: true, events: newestFirst(started(bash("old", "Left over"), "turn_1"), completed(bash("c1"), "turn_2")), workers: [] })).toBeNull();
  });

  it("skips thinking and the agent's own streaming text, and suppressed items", () => {
    const events = newestFirst(
      started({ type: "toolCall", id: "t1", tool: "secret_tool", presentation: { suppress: true, label: { pending: "Hidden" } } }),
      started({ type: "reasoning", id: "r1" }),
      started(reply("a1", "partial")),
    );
    expect(summarizeActivity({ active: true, events, workers: [] })).toBeNull();
  });

  it("is null with nothing to say, so the feed just says it is working", () => {
    expect(summarizeActivity({ active: true, events: [], workers: [{ title: "web" }] })).toBeNull();
  });

  it("keeps a summary to one bounded line", () => {
    const text = summarizeActivity({ active: true, events: [started(bash("c1", `${"a".repeat(400)}\nsecond line`))], workers: [] })?.text ?? "";
    expect(text).toHaveLength(MAX_SUMMARY);
    expect(text.endsWith("…")).toBe(true);
    expect(text).not.toContain("\n");
  });
});

describe("summarizeActivity while idle", () => {
  it("names a few running workers", () => {
    expect(summarizeActivity({ active: false, events: [], workers: [{ title: "web" }] })).toEqual({ kind: "workers", text: "Waiting on 1 worker: web" });
    expect(summarizeActivity({ active: false, events: [], workers: [{ title: "web" }, { title: "api" }] })).toEqual({ kind: "workers", text: "Waiting on 2 workers: web, api" });
  });

  it("collapses many workers, or untitled ones, to a count", () => {
    const many = Array.from({ length: MAX_NAMED_WORKERS + 1 }, (_, index) => ({ title: `w${index}` }));
    expect(summarizeActivity({ active: false, events: [], workers: many })).toEqual({ kind: "workers", text: `Waiting on ${many.length} workers` });
    expect(summarizeActivity({ active: false, events: [], workers: [{ title: "web" }, { title: null }] })).toEqual({ kind: "workers", text: "Waiting on 2 workers" });
  });

  it("is null with no workers, whatever the events say", () => {
    expect(summarizeActivity({ active: false, events: [started(bash("c1", "Stale"))], workers: [] })).toBeNull();
  });
});

describe("itemLabel", () => {
  it("describes each kind of work the way the activity view does", () => {
    expect(itemLabel({ type: "fileRead", id: "1", path: "/repo/src/app.tsx" })).toBe("Reading app.tsx");
    expect(itemLabel({ type: "search", id: "2", query: "useFeed" })).toBe("Searching for useFeed");
    expect(itemLabel({ type: "webSearch", id: "3", queries: ["bb plugin sdk"] })).toBe("Searching the web for bb plugin sdk");
    expect(itemLabel({ type: "fileChange", id: "4", changes: [{ path: "a/x.ts" }, { path: "b/x.ts" }, { path: "y.ts" }] })).toBe("Editing x.ts, y.ts");
    expect(itemLabel({ type: "delegation", id: "5", label: "Fix the tests" })).toBe("Delegating: Fix the tests");
    expect(itemLabel({ type: "toolCall", id: "6", tool: "send_user_message", presentation: { label: { pending: "Sending a message to you" } } })).toBe("Sending a message to you");
    expect(itemLabel({ type: "toolCall", id: "7", tool: "lookup", presentation: { label: { pending: "Looking up" }, detail: "AVP 263" } })).toBe("Looking up: AVP 263");
    expect(itemLabel({ type: "toolCall", id: "8", tool: "mcp__x__y" })).toBe("Using mcp__x__y");
    expect(itemLabel({ type: "someFutureItem", id: "9" })).toBeNull();
    expect(itemLabel({ type: "someFutureItem", id: "10", presentation: { title: "Doing a new thing" } })).toBe("Doing a new thing");
  });
});

describe("sameActivity", () => {
  it("compares by kind and text", () => {
    expect(sameActivity(null, null)).toBe(true);
    expect(sameActivity({ kind: "tool", text: "a" }, { kind: "tool", text: "a" })).toBe(true);
    expect(sameActivity({ kind: "tool", text: "a" }, { kind: "reply", text: "a" })).toBe(false);
    expect(sameActivity({ kind: "tool", text: "a" }, null)).toBe(false);
  });
});

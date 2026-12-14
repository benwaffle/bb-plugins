import { describe, expect, it } from "vitest";
import { eventLog, paymentRetryTurn } from "./test-fixtures.js";
import { bounded, buildTranscript, isLongTurn, latestTurnStats } from "./transcript.js";

describe("bounded", () => {
  it("keeps short text and cuts long text in the middle", () => {
    expect(bounded("short", 100)).toBe("short");
    const cut = bounded(`HEAD${"x".repeat(1_000)}TAIL`, 100);
    expect(cut.length).toBeLessThanOrEqual(100);
    expect(cut.startsWith("HEAD")).toBe(true);
    expect(cut.endsWith("TAIL")).toBe(true);
    expect(cut).toContain("omitted");
  });
});

describe("buildTranscript", () => {
  it("is empty until the assistant has replied", () => {
    expect(buildTranscript(eventLog().user("hi").events, 10_000)).toBe("");
  });

  it("includes user messages, tool calls with diffs and output, and replies, but not reasoning", () => {
    const log = paymentRetryTurn();
    log.reasoning("secret chain of thought");
    const transcript = buildTranscript(log.events, 60_000);
    expect(transcript).toContain("USER: Checkout keeps timing out");
    expect(transcript).toContain("TOOL: ran `npm test`\n12 passing");
    expect(transcript).toContain("update src/checkout.ts\n-  await chargeCard(order)");
    expect(transcript).toContain("ASSISTANT: Done. I added automatic retries");
    expect(transcript).not.toContain("secret chain of thought");
  });

  it("keeps the first message and the newest work when the conversation is over budget", () => {
    const log = eventLog().user("FIRST TASK");
    for (let index = 0; index < 50; index += 1) log.command(`step ${index}`, "o".repeat(500));
    log.reply("LATEST REPLY");
    const transcript = buildTranscript(log.events, 5_000);
    expect(transcript.length).toBeLessThanOrEqual(5_000);
    expect(transcript).toContain("FIRST TASK");
    expect(transcript).toContain("LATEST REPLY");
    expect(transcript).toContain("step 49");
    expect(transcript).not.toContain("step 0`");
  });

  it("orders events by sequence whatever order they arrive in", () => {
    const transcript = buildTranscript([...paymentRetryTurn().events].reverse(), 60_000);
    expect(transcript.indexOf("USER:")).toBeLessThan(transcript.indexOf("ASSISTANT:"));
  });
});

describe("latestTurnStats", () => {
  it("counts the tool calls and time of the latest turn only", () => {
    const log = eventLog().user("one").command("a", "").command("b", "").reply("ok");
    log.user("two").command("c", "", 30_000).reply("done", 5_000);
    const stats = latestTurnStats(log.events);
    expect(stats).toEqual({ toolCalls: 1, durationMs: 35_000, latestSeq: log.events.at(-1)?.seq });
  });

  it("returns null without a turn/started", () => {
    expect(latestTurnStats([])).toBeNull();
  });

  it("calls a turn long by tool count or by duration", () => {
    const gate = { minToolCalls: 5, minTurnSeconds: 120 };
    expect(isLongTurn({ toolCalls: 5, durationMs: 1_000, latestSeq: 1 }, gate)).toBe(true);
    expect(isLongTurn({ toolCalls: 0, durationMs: 120_000, latestSeq: 1 }, gate)).toBe(true);
    expect(isLongTurn({ toolCalls: 4, durationMs: 119_999, latestSeq: 1 }, gate)).toBe(false);
  });
});

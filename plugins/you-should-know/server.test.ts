import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import type { CompleteOutput, Note, ThreadState } from "./contract.js";
import plugin from "./server.js";
import { eventLog, paymentRetryTurn } from "./test-fixtures.js";
import type { RecordedEvent } from "./transcript.js";

const USAGE = { inputTokens: 3, outputTokens: 40, cacheReadInputTokens: 900, cacheCreationInputTokens: 5_000, costUsd: 0.02 };
const NOTE_REPLY = JSON.stringify({
  note: { tag: "heads_up", text: "We added automatic retries to the payment call, but a retry could charge a customer twice.", topic: "payment retry double charge" },
});
const NOTHING = JSON.stringify({ note: null });

type Reply = CompleteOutput | (() => Promise<CompleteOutput>);

function ok(text: string): CompleteOutput {
  return { ok: true, text, durationMs: 1_200, usage: USAGE };
}

function setup(args: {
  events?: RecordedEvent[];
  replies?: Reply[];
  settings?: Record<string, string | number | boolean>;
  thread?: Parameters<typeof makeThreadResponse>[0];
} = {}) {
  const replies = [...(args.replies ?? [ok(NOTE_REPLY)])];
  const prompts: { system: string; prompt: string }[] = [];
  let events = args.events ?? paymentRetryTurn().events;
  const thread = makeThreadResponse({ id: "thr_pay", projectId: "proj_shop", providerId: "claude-code", status: "idle", ...args.thread });
  const fake = createFakePluginHost({
    pluginId: "you-should-know",
    ...(args.settings === undefined ? {} : { settings: args.settings }),
    sdk: {
      system: { config: async () => ({ primaryHostId: "host-primary" }) as never },
      threads: {
        get: async () => thread as never,
        events: {
          list: async (input: { beforeSeq?: number | string; types?: readonly string[] }) => {
            const wanted = new Set(input.types ?? []);
            const before = input.beforeSeq === undefined ? Infinity : Number(input.beforeSeq);
            return [...events]
              .filter((event) => wanted.has(event.type) && event.seq < before)
              .sort((a, b) => b.seq - a.seq)
              .slice(0, 100)
              .map((event) => ({ id: `evt_${event.seq}`, threadId: thread.id, scope: { kind: "thread" }, ...event })) as never;
          },
        },
      },
      projects: { get: async () => ({ id: "proj_shop" }) as never },
    },
    experimental_callHostRpc: async (call) => {
      if (call.method === "status") return { claudePath: "/bin/claude", loggedIn: true, message: null };
      const input = call.input as { system: string; prompt: string };
      prompts.push({ system: input.system, prompt: input.prompt });
      const next = replies.shift();
      if (next === undefined) throw new Error("unexpected claude call");
      return typeof next === "function" ? next() : next;
    },
  });
  plugin(fake.bb);
  const { harness } = fake;
  return {
    harness,
    thread,
    prompts,
    setEvents(next: RecordedEvent[]) {
      events = next;
    },
    idle: () => harness.emitThreadEvent("thread.idle", { thread, lastAssistantText: null }),
    state: () => harness.callRpc("get", { threadId: thread.id }) as Promise<ThreadState>,
    claudeCalls: () => harness.experimental_hostRpcCalls.filter((call) => call.method === "complete").length,
  };
}

describe("checks on thread.idle", () => {
  it("checks a long turn once and shows the note it returns", async () => {
    const t = setup();
    await t.idle();
    expect(t.claudeCalls()).toBe(1);
    expect(t.prompts[0]?.prompt).toContain("withRetry(() => chargeCard(order)");
    const state = await t.state();
    expect(state.note).toMatchObject({ tag: "heads_up", topic: "payment retry double charge", status: "shown", threadId: "thr_pay" });
    expect(t.harness.realtimeSignals).toContainEqual({ channel: "changed", payload: { threadId: "thr_pay" } });
    // The same turn going idle again does not pay for a second check.
    await t.idle();
    expect(t.claudeCalls()).toBe(1);
  });

  it("never checks a short turn", async () => {
    const t = setup({ events: eventLog().user("rename foo").command("sed -i s/foo/bar/ a.ts", "").reply("Renamed.").events });
    await t.idle();
    expect(t.claudeCalls()).toBe(0);
  });

  it("checks a turn with few tools that ran for a long time", async () => {
    const t = setup({ events: eventLog().user("run the suite").command("npm test", "ok", 200_000).reply("All green.").events, replies: [ok(NOTHING)] });
    await t.idle();
    expect(t.claudeCalls()).toBe(1);
    expect((await t.state()).note).toBeNull();
  });

  it("uses the configured minimum turn size", async () => {
    const t = setup({ settings: { minToolCalls: 10, minTurnSeconds: 600 } });
    await t.idle();
    expect(t.claudeCalls()).toBe(0);
  });

  it("skips helper threads of any plugin, hidden threads, and archived threads", async () => {
    for (const thread of [{ originPluginId: "composer-predictions" }, { originPluginId: "you-should-know" }, { visibility: "hidden" as const }, { archivedAt: 1 }]) {
      const t = setup({ thread });
      await t.idle();
      expect(t.claudeCalls()).toBe(0);
    }
  });

  it("checks automation-run threads like the user's own", async () => {
    const t = setup({ thread: { originPluginId: "automations" } });
    await t.idle();
    expect(t.claudeCalls()).toBe(1);
  });

  it("checks only Claude Code threads by default, and says why in status", async () => {
    for (const providerId of ["codex", "pi"]) {
      const t = setup({ thread: { providerId } });
      await t.idle();
      expect(t.claudeCalls()).toBe(0);
      expect((await t.state()).enabled).toBe(false);
      const forced = JSON.parse((await t.harness.runCli(["check", "thr_pay", "--json"])).stdout ?? "{}");
      expect(forced).toMatchObject({ ran: false, reason: expect.stringContaining(`runs on ${providerId}, not Claude Code`) });
      const status = await t.harness.runCli(["status", "--thread", "thr_pay"]);
      expect(status.stdout).toContain("Providers checked: Claude Code only");
      expect(status.stdout).toContain(`Skipped: the thread runs on ${providerId}, not Claude Code`);
      expect(t.claudeCalls()).toBe(0);
    }
  });

  it("checks other providers' threads once that setting is on", async () => {
    const t = setup({ thread: { providerId: "codex" }, settings: { otherProviders: true } });
    await t.idle();
    expect(t.claudeCalls()).toBe(1);
    const status = await t.harness.runCli(["status", "--thread", "thr_pay"]);
    expect(status.stdout).toContain("Providers checked: all");
    expect(status.stdout).toContain("Never skipped");
  });

  it("runs at most one check per thread at a time", async () => {
    let release!: (value: CompleteOutput) => void;
    const t = setup({ replies: [() => new Promise((resolve) => (release = resolve))] });
    const first = t.idle();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await t.state()).checking).toBe(true);
    t.setEvents(paymentRetryTurn().command("echo more", "").reply("more").events);
    await t.idle();
    release(ok(NOTHING));
    await first;
    expect(t.claudeCalls()).toBe(1);
    expect((await t.state()).checking).toBe(false);
  });

  it("drops a note on a topic already known, and sends known topics with the check", async () => {
    const t = setup({ replies: [ok(NOTE_REPLY), ok(NOTE_REPLY.replace("payment retry double charge", "payment retries can double charge"))] });
    await t.idle();
    const note = (await t.state()).note as Note;
    await t.harness.callRpc("act", { noteId: note.id, action: "known" });
    t.setEvents(paymentRetryTurn().user("now add logging").command("a", "").command("b", "").command("c", "").command("d", "").command("e", "").reply("Logged.").events);
    await t.idle();
    expect(t.claudeCalls()).toBe(2);
    expect(t.prompts[1]?.prompt).toContain("ALREADY KNOWN (the developer said they know these; never raise them again):\n- payment retry double charge");
    expect((await t.state()).note).toBeNull();
    const status = JSON.parse((await t.harness.runCli(["status", "--json"])).stdout ?? "{}");
    expect(status.checks.outcomes).toEqual({ note: 1, duplicate: 1 });
  });

  it("does not check while a note is still on screen", async () => {
    const t = setup();
    await t.idle();
    t.setEvents(paymentRetryTurn().user("again").command("a", "").command("b", "").command("c", "").command("d", "").command("e", "").reply("ok").events);
    await t.idle();
    expect(t.claudeCalls()).toBe(1);
  });

  it("does not check a project or thread that is turned off, and follows a thread override", async () => {
    const t = setup();
    await t.harness.runCli(["off", "--project", "proj_shop"]);
    await t.idle();
    expect(t.claudeCalls()).toBe(0);
    expect((await t.state()).enabled).toBe(false);
    await t.harness.runCli(["on", "--thread", "thr_pay"]);
    await t.idle();
    expect(t.claudeCalls()).toBe(1);
  });

  it("does not check anything when suggestions are off globally", async () => {
    const t = setup({ settings: { enabled: false } });
    await t.idle();
    expect(t.claudeCalls()).toBe(0);
  });

  it("treats a malformed reply as an error and shows nothing", async () => {
    const t = setup({ replies: [ok("I think there is a risk with retries.")] });
    await t.idle();
    expect((await t.state()).note).toBeNull();
    const status = JSON.parse((await t.harness.runCli(["status", "--json"])).stdout ?? "{}");
    expect(status.last).toMatchObject({ outcome: "error", error: expect.stringContaining("Unusable reply") });
  });

  it("expires the note on screen when a new turn starts", async () => {
    const t = setup();
    await t.idle();
    await t.harness.emitThreadEvent("thread.active", { thread: { ...t.thread, status: "active" } });
    expect((await t.state()).note).toBeNull();
    const [note] = JSON.parse((await t.harness.runCli(["list", "--json"])).stdout ?? "[]") as Note[];
    expect(note?.status).toBe("expired");
  });
});

describe("answering a note", () => {
  async function withNote() {
    const t = setup({ replies: [ok(NOTE_REPLY), ok("Here's why:\n- **A timed-out payment can still go through.** The retry charges again.\n- Use an idempotency key.")] });
    await t.idle();
    return { ...t, note: (await t.state()).note as Note };
  }

  it("fetches the explainer once on Learn more and keeps it", async () => {
    const t = await withNote();
    const explained = (await t.harness.callRpc("learn", { noteId: t.note.id })) as Note;
    expect(explained.explanation).toBe("- **A timed-out payment can still go through.** The retry charges again.\n- Use an idempotency key.");
    expect(t.prompts[1]?.prompt).toContain("THE NOTE (a risk):\nWe added automatic retries");
    await t.harness.callRpc("learn", { noteId: t.note.id });
    expect(t.claudeCalls()).toBe(2);
    expect((await t.state()).note?.explanation).toBe(explained.explanation);
  });

  it("closes the note on Knew this already, Dismiss, or Chat in main session", async () => {
    for (const [action, status] of [["known", "known"], ["dismiss", "dismissed"], ["discussed", "discussed"]] as const) {
      const t = await withNote();
      const answered = (await t.harness.callRpc("act", { noteId: t.note.id, action })) as Note;
      expect(answered.status).toBe(status);
      expect((await t.state()).note).toBeNull();
      const known = JSON.parse((await t.harness.runCli(["list", "--known", "--json"])).stdout ?? "[]");
      expect(known.length).toBe(action === "dismiss" ? 0 : 1);
    }
  });
});

describe("CLI", () => {
  it("prints status with the measured cost of checks", async () => {
    const t = setup();
    await t.idle();
    const result = await t.harness.runCli(["status"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Model: claude-sonnet-5-5");
    expect(result.stdout).toContain("Checks after a turn with 5+ tool calls or 120s+");
    expect(result.stdout).toContain("claude: /bin/claude (logged in)");
    expect(result.stdout).toContain("Average check: 5903 tokens in (900 cache read, 5000 cache write), 40 out, $0.0200 at list price");
  });

  it("lists the check log with tokens and cost", async () => {
    const t = setup();
    await t.idle();
    const text = (await t.harness.runCli(["list", "--checks"])).stdout ?? "";
    expect(text).toContain("check note  thread thr_pay");
    expect(text).toContain("5903 tokens in");
    const records = JSON.parse((await t.harness.runCli(["list", "--checks", "--thread", "thr_other", "--json"])).stdout ?? "");
    expect(records).toEqual([]);
  });

  it("quotes a note for the main session and marks it discussed", async () => {
    const t = setup();
    await t.idle();
    const note = (await t.state()).note as Note;
    const result = await t.harness.runCli(["quote", note.id]);
    expect(result.stdout).toBe(`Here is a note offered by a side agent:\n> ${note.text}`);
    expect((await t.state()).note).toBeNull();
  });

  it("checks a thread on demand, ignoring the turn size", async () => {
    const t = setup({ events: eventLog().user("hi").reply("hello").events, replies: [ok(NOTHING)] });
    const result = await t.harness.runCli(["check", "thr_pay", "--json"]);
    expect(JSON.parse(result.stdout ?? "{}")).toMatchObject({ ran: true, outcome: "none", usage: USAGE });
  });

  it("forgets topics so they may be raised again", async () => {
    const t = setup();
    await t.idle();
    const note = (await t.state()).note as Note;
    await t.harness.runCli(["known", note.id]);
    expect((await t.harness.runCli(["forget", "payment retry double charge"])).stdout).toBe("Forgot 2 entries");
    expect((await t.harness.runCli(["list", "--known", "--json"])).stdout).toBe("[]");
  });

  it("turns suggestions off and on globally through the setting", async () => {
    const t = setup();
    expect((await t.harness.runCli(["off"])).stdout).toBe("Suggestions are off globally");
    expect((await t.harness.runCli(["status", "--json"])).stdout).toContain('"enabled":false');
    await t.harness.runCli(["on"]);
    expect((await t.harness.runCli(["status", "--json"])).stdout).toContain('"enabled":true');
  });

  it("rejects bad input with usage", async () => {
    const t = setup();
    expect((await t.harness.runCli(["frobnicate"])).exitCode).toBe(1);
    expect((await t.harness.runCli(["off", "--thread"])).stderr).toContain("--thread needs an id");
    expect((await t.harness.runCli(["reset"])).stderr).toContain("reset needs --thread");
    expect((await t.harness.runCli(["learn", "nope"])).stderr).toBe("No note nope");
  });
});

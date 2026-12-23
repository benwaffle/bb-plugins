import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { TOOL_NAME } from "./channel.js";
import type { Activity, Feed, UserMessage } from "./contract.js";
import { MAX_PROMPTS, READS_PER_FEED } from "./feed.js";
import { COORDINATOR_ROLE } from "./role.js";
import plugin, { ACTIVITY_TIMEOUT_MS } from "./server.js";

const THREAD = "thr_orch";
const PROJECT = "proj_shop";

interface StoredPrompt {
  id: string;
  seq: number;
  createdAt: number;
  text: string;
  initiator: "user" | "agent" | "system";
  senderThreadId: string | null;
}

interface FakeEvent {
  seq: number;
  type: "item/started" | "item/completed";
  turnId: string;
  item: Record<string, unknown>;
}

function setup(options: { quiet?: boolean } = {}) {
  const live = {
    status: "active" as "active" | "idle",
    events: [] as FakeEvent[],
    children: [] as { id: string; title: string; status: "active" | "idle"; archivedAt?: number | null }[],
    eventReads: 0,
    /** `threads.get` never answers, as bb does while it is overloaded. */
    hangGet: false,
    /** Threads bb no longer has: every read of one fails with bb's 404. */
    missing: new Set<string>(),
    /** Every bb SDK call, by method name. */
    calls: [] as string[],
  };
  const gone = (threadId: string) => {
    if (live.missing.has(threadId)) throw new Error("HTTP 404 Thread not found");
  };
  const metadata = new Map<string, Record<string, unknown>>([[THREAD, options.quiet === false ? {} : { quiet: true }]]);
  const prompts: StoredPrompt[] = [
    { id: "msg_1", seq: 3, createdAt: 1_000, text: "Ship the release", initiator: "user", senderThreadId: null },
    { id: "msg_2", seq: 9, createdAt: 3_000, text: "Worker report: tests green", initiator: "agent", senderThreadId: "thr_worker" },
  ];
  const sent: { threadId: string; text: string }[] = [];
  const spawned: unknown[] = [];
  const messageReads: number[] = [];
  const fake = createFakePluginHost({
    pluginId: "quiet-orchestrator",
    agentSkillIds: ["quiet-orchestrator"],
    sdk: {
      threads: {
        getPluginMetadata: async ({ threadId }: { threadId: string }) => {
          live.calls.push("getPluginMetadata");
          gone(threadId);
          return (metadata.get(threadId) ?? {}) as never;
        },
        updatePluginMetadata: async ({ threadId, set, remove }: { threadId: string; set?: Record<string, unknown>; remove?: string[] }) => {
          const next = { ...(metadata.get(threadId) ?? {}), ...set };
          for (const key of remove ?? []) delete next[key];
          metadata.set(threadId, next);
          return next as never;
        },
        experimental_listPluginMetadata: async ({ threadIds }: { threadIds: readonly string[] }) =>
          ({ threads: threadIds.map((threadId) => ({ threadId, metadata: metadata.get(threadId) ?? {} })) }) as never,
        conversationOutline: async () => {
          live.calls.push("conversationOutline");
          return { items: prompts.map((prompt) => ({ id: prompt.id, messageSeq: prompt.seq, role: "user", preview: prompt.text, attachmentSummary: null })), maxSeq: 10 } as never;
        },
        message: async ({ seq }: { seq: number }) => {
          live.calls.push("message");
          messageReads.push(seq);
          const prompt = prompts.find((entry) => entry.seq === seq);
          if (prompt === undefined) throw new Error(`no message ${seq}`);
          return {
            message: { kind: "conversation", role: "user", id: prompt.id, createdAt: prompt.createdAt, text: prompt.text, initiator: prompt.initiator, senderThreadId: prompt.senderThreadId, attachments: null },
            before: [],
            after: [],
          } as never;
        },
        send: async ({ threadId, input }: { threadId: string; input: readonly { type: string; text?: string }[] }) => {
          sent.push({ threadId, text: input[0]?.text ?? "" });
          return {} as never;
        },
        get: async ({ threadId }: { threadId: string }) => {
          live.calls.push("get");
          gone(threadId);
          if (live.hangGet) await new Promise(() => {});
          return makeThreadResponse({ id: threadId, projectId: PROJECT, providerId: "claude-code", environmentId: "env_1", status: live.status }) as never;
        },
        list: async ({ parentThreadId }: { parentThreadId?: string }) => {
          live.calls.push("list");
          return (parentThreadId === THREAD ? live.children.map((child) => makeThreadResponse({ ...child, archivedAt: child.archivedAt ?? null, projectId: PROJECT, parentThreadId: THREAD })) : []) as never;
        },
        events: {
          list: async ({ types, order }: { types?: readonly string[]; order?: "asc" | "desc" }) => {
            live.eventReads++;
            live.calls.push("events.list");
            const rows = live.events
              .filter((event) => types === undefined || types.includes(event.type))
              .map((event) => ({ id: `ev_${event.seq}`, seq: event.seq, createdAt: event.seq, threadId: THREAD, type: event.type, scope: { kind: "turn", turnId: event.turnId }, data: { providerThreadId: "p", item: event.item } }));
            return (order === "desc" ? rows.reverse() : rows) as never;
          },
          wait: async () => null as never,
        },
        spawn: async (args: unknown) => {
          spawned.push(args);
          return makeThreadResponse({ id: "thr_new", projectId: PROJECT }) as never;
        },
      },
    },
  });
  plugin(fake.bb);
  const { harness } = fake;
  const send = (input: Record<string, unknown>) => harness.callAgentTool(TOOL_NAME, input, { threadId: THREAD, projectId: PROJECT });
  const configure = (pluginMetadata: Record<string, unknown>) =>
    harness.resolveAgentConfiguration(makePluginAgentConfigurationContext({ pluginMetadata: pluginMetadata as never, thread: { id: THREAD }, project: { id: PROJECT } }));
  return {
    harness,
    live,
    metadata,
    prompts,
    sent,
    spawned,
    messageReads,
    send,
    configure,
    feed: () => harness.callRpc("feed", { threadId: THREAD }) as Promise<Feed>,
    activity: () => harness.callRpc("activity", { threadId: THREAD }) as Promise<{ threadId: string; activity: Activity | null }>,
    cli: (...argv: string[]) => harness.runCli(argv, { threadId: THREAD, projectId: PROJECT }),
  };
}

function textOf(result: unknown): string {
  if (typeof result === "string") return result;
  const content = (result as { content: { text?: string }[] }).content;
  return content.map((part) => part.text ?? "").join("");
}

describe("agent configuration", () => {
  it("gives a quiet thread the tool, the skill, and the quiet-mode instructions", async () => {
    const t = setup();
    const quiet = await t.configure({ quiet: true });
    expect(quiet.tools.map((tool) => tool.name)).toEqual([TOOL_NAME]);
    expect(quiet.skills).toEqual(["quiet-orchestrator"]);
    expect(quiet.instructions).toContain("This thread is in quiet mode");
  });

  it("gives a thread with quiet mode off no tool, no skill, and no instructions", async () => {
    const t = setup({ quiet: false });
    // Standing project instructions must not reach a thread that is not quiet.
    await t.cli("instructions", "set", "Delegate", "everything", "to", "workers.");
    for (const metadata of [{}, { quiet: false }, { quiet: "true" }, { quiet: 1 }]) {
      const loud = await t.configure(metadata);
      expect(loud.tools).toEqual([]);
      expect(loud.skills).toEqual([]);
      expect(loud.instructions).toBeNull();
    }
  });

  it("removes the tool, the skill, and the instructions from the next session once quiet mode is turned off", async () => {
    const t = setup();
    const stored = () => t.metadata.get(THREAD) ?? {};
    const before = await t.configure(stored());
    expect(before.tools.map((tool) => tool.name)).toEqual([TOOL_NAME]);
    expect(before.skills).toEqual(["quiet-orchestrator"]);
    expect(before.instructions).not.toBeNull();

    expect((await t.cli("off")).exitCode).toBe(0);
    expect(stored()).toEqual({});
    const after = await t.configure(stored());
    expect(after.tools).toEqual([]);
    expect(after.skills).toEqual([]);
    expect(after.instructions).toBeNull();
    // A session still running with the old tool set cannot send any more.
    const refused = await t.send({ kind: "markdown", text: "still there?" });
    expect((refused as { isError?: boolean }).isError).toBe(true);
    expect(textOf(refused)).toContain("Quiet mode is off");

    expect((await t.cli("on")).exitCode).toBe(0);
    expect((await t.configure(stored())).tools.map((tool) => tool.name)).toEqual([TOOL_NAME]);
  });

  it("adds the project's standing instructions to its quiet threads", async () => {
    const t = setup();
    expect((await t.cli("instructions", "set", "Delegate", "everything", "to", "workers.")).exitCode).toBe(0);
    expect((await t.configure({ quiet: true })).instructions).toContain("Delegate everything to workers.");
    expect((await t.cli("instructions", "show")).stdout).toBe("Delegate everything to workers.\n");
    await t.cli("instructions", "clear");
    expect((await t.configure({ quiet: true })).instructions).not.toContain("Project instructions");
  });

  it("gives a coordinator thread the quiet guidance, then the role, then the project's instructions", async () => {
    const t = setup();
    await t.cli("instructions", "set", "Run the linter before every commit.");
    const coordinator = await t.configure({ quiet: true, role: "coordinator" });
    expect(coordinator.tools.map((tool) => tool.name)).toEqual([TOOL_NAME]);
    expect(coordinator.skills).toEqual(["quiet-orchestrator"]);
    const text = coordinator.instructions ?? "";
    const quietAt = text.indexOf("This thread is in quiet mode");
    const roleAt = text.indexOf(COORDINATOR_ROLE);
    const projectAt = text.indexOf("Run the linter before every commit.");
    expect(quietAt).toBeGreaterThanOrEqual(0);
    expect(roleAt).toBeGreaterThan(quietAt);
    expect(projectAt).toBeGreaterThan(roleAt + COORDINATOR_ROLE.length);
  });

  it("keeps today's quiet instructions for a quiet thread with no role or another value", async () => {
    const t = setup();
    for (const metadata of [{ quiet: true }, { quiet: true, role: "none" }, { quiet: true, role: "Coordinator" }, { quiet: true, role: true }]) {
      const quiet = await t.configure(metadata);
      expect(quiet.tools.map((tool) => tool.name)).toEqual([TOOL_NAME]);
      expect(quiet.instructions).toContain("This thread is in quiet mode");
      expect(quiet.instructions).not.toContain("Coordinator role");
    }
  });

  it("gives a coordinator thread with quiet mode off nothing", async () => {
    const t = setup({ quiet: false });
    const off = await t.configure({ role: "coordinator" });
    expect(off.tools).toEqual([]);
    expect(off.skills).toEqual([]);
    expect(off.instructions).toBeNull();
  });

  it("names only real bb flags and the worker report channel in the role", () => {
    expect(COORDINATOR_ROLE).toContain("bb thread spawn --project \"$BB_PROJECT_ID\" --parent-self");
    expect(COORDINATOR_ROLE).toContain("--prompt-file");
    expect(COORDINATOR_ROLE).toContain("bb thread tell <your thread id>");
    expect(COORDINATOR_ROLE).toContain("bb thread list --parent-thread");
    expect(COORDINATOR_ROLE).toContain("bb thread archive");
    // Generic for any project: nothing about bb's own repository.
    expect(COORDINATOR_ROLE).not.toMatch(/fork\/main|turbo|pnpm|bb-plugins/u);
  });

  it("refuses instructions over the limit", async () => {
    const t = setup();
    const result = await t.cli("instructions", "set", "x".repeat(9_000));
    expect(result.exitCode).not.toBe(0);
  });
});

describe(TOOL_NAME, () => {
  it("stores the message, signals the app, and shows it in the feed with the user's own prompts only", async () => {
    const t = setup();
    expect(textOf(await t.send({ text: "Release is out." }))).toMatch(/^Shown to the user as a message \(qm_[0-9a-f]{12}\)\.$/u);
    expect(t.harness.realtimeSignals).toContainEqual({ channel: "changed", payload: { threadId: THREAD } });
    const feed = await t.feed();
    expect(feed.quiet).toBe(true);
    expect(feed.entries.map((entry) => (entry.type === "user" ? `user:${entry.prompt.text}` : `sent:${entry.message.text}`))).toEqual([
      "user:Ship the release",
      "sent:Release is out.",
    ]);
  });

  it("names the user-role messages it leaves out, so the app does not wait for them", async () => {
    const t = setup();
    expect((await t.feed()).otherUserIds).toEqual(["msg_2"]);
  });

  it("answers with a bounded number of bb calls however long the thread is, then signals once the rest is read", async () => {
    const t = setup();
    for (let index = 0; index < 5_000; index++) {
      t.prompts.push({ id: `msg_w${index}`, seq: 100 + index, createdAt: 10_000 + index, text: `report ${index}`, initiator: "agent", senderThreadId: "thr_worker" });
    }
    const feed = await t.feed();
    expect(t.live.calls.length).toBeLessThanOrEqual(2 + READS_PER_FEED);
    expect(t.live.calls.filter((call) => call === "message")).toHaveLength(READS_PER_FEED);
    expect(feed.otherUserIds).toHaveLength(MAX_PROMPTS);
    const signals = t.harness.realtimeSignals.length;
    await vi.waitFor(() => expect(t.harness.realtimeSignals.slice(signals)).toContainEqual({ channel: "changed", payload: { threadId: THREAD } }));
    expect(t.messageReads).toHaveLength(MAX_PROMPTS);
    t.live.calls.length = 0;
    await t.feed();
    expect(t.live.calls).toEqual(["getPluginMetadata", "conversationOutline"]);
  });

  it("reads each prompt once across feed refreshes", async () => {
    const t = setup();
    await t.feed();
    await t.feed();
    expect(t.messageReads).toEqual([9, 3]);
  });

  it("returns the validation error so the agent can retry", async () => {
    const t = setup();
    const result = await t.send({ kind: "decision", text: "Ship?", options: ["Yes"] });
    expect(result).toMatchObject({ isError: true });
    expect(textOf(result)).toContain("2-6 options");
    expect((await t.feed()).entries.filter((entry) => entry.type === "message")).toEqual([]);
  });

  it("tells the agent to reply normally once quiet mode is off", async () => {
    const t = setup({ quiet: false });
    const result = await t.send({ text: "hi" });
    expect(result).toMatchObject({ isError: true });
    expect(textOf(result)).toContain("Quiet mode is off");
    expect(await t.feed()).toEqual({ threadId: THREAD, quiet: false, entries: [], truncated: false, otherUserIds: [] });
  });
});

describe("decisions", () => {
  async function decision(t: ReturnType<typeof setup>): Promise<UserMessage> {
    await t.send({ kind: "decision", text: "Which branch?\nPick one.", options: ["main", "release"] });
    const entry = (await t.feed()).entries.find((item) => item.type === "message");
    if (entry?.type !== "message") throw new Error("no decision");
    return entry.message;
  }

  it("sends the pick to the agent as the user and locks the card", async () => {
    const t = setup();
    const message = await decision(t);
    const answered = await t.harness.callRpc("answer", { threadId: THREAD, messageId: message.id, option: "release" });
    expect(answered).toMatchObject({ kind: "decision", answer: "release" });
    expect(t.sent).toEqual([{ threadId: THREAD, text: 'Answer to "Which branch?": release' }]);
    // Clicking the same option again is a no-op; another option is refused.
    await t.harness.callRpc("answer", { threadId: THREAD, messageId: message.id, option: "release" });
    await expect(t.harness.callRpc("answer", { threadId: THREAD, messageId: message.id, option: "main" })).rejects.toThrow(/Already answered/u);
    expect(t.sent).toHaveLength(1);
  });

  it("refuses an option that was not offered", async () => {
    const t = setup();
    const message = await decision(t);
    await expect(t.harness.callRpc("answer", { threadId: THREAD, messageId: message.id, option: "dev" })).rejects.toThrow(/not one of the options/u);
    expect(t.sent).toEqual([]);
  });

  it("answers from the CLI too", async () => {
    const t = setup();
    const message = await decision(t);
    const result = await t.cli("answer", message.id, "main");
    expect(result.stdout).toBe(`Answered ${message.id}: main\n`);
    expect(t.sent[0]?.text).toBe('Answer to "Which branch?": main');
  });
});

describe("quiet mode switch", () => {
  it("turns on and off from the CLI and the app, and lists quiet threads", async () => {
    const t = setup({ quiet: false });
    expect((await t.cli("on")).stdout).toContain(`Quiet mode is on for ${THREAD}`);
    expect(t.metadata.get(THREAD)).toEqual({ quiet: true });
    expect(await t.harness.callRpc("quietThreads", { threadIds: [THREAD, "thr_other"] })).toEqual({ quiet: [THREAD] });
    await t.harness.callRpc("setQuiet", { threadId: THREAD, quiet: false });
    expect(t.metadata.get(THREAD)).toEqual({});
    expect((await t.cli("status", "--json")).stdout).toBe(`${JSON.stringify({ threadId: THREAD, quiet: false, messages: 0, openDecisions: 0 })}\n`);
  });

  it("starts a thread that is quiet from its first turn, in the --like thread's environment", async () => {
    const t = setup();
    const result = await t.cli("new", "--role", "none", "--title", "Orchestrator", "Coordinate", "the", "release");
    expect(result.stdout).toBe("Started quiet thread thr_new\n");
    expect(t.spawned).toMatchObject([
      {
        projectId: PROJECT,
        environment: { type: "reuse", environmentId: "env_1" },
        providerId: "claude-code",
        prompt: "Coordinate the release",
        pluginMetadata: { quiet: true },
        title: "Orchestrator",
      },
    ]);
    expect((t.spawned[0] as { pluginMetadata: Record<string, unknown> }).pluginMetadata).toEqual({ quiet: true });
  });

  it("starts a coordinator thread by default", async () => {
    const t = setup();
    const result = await t.cli("new", "Add", "a", "test");
    expect(result.stdout).toBe("Started coordinator thread thr_new\n");
    expect(t.spawned).toMatchObject([{ prompt: "Add a test", pluginMetadata: { quiet: true, role: "coordinator" } }]);
    expect(JSON.parse((await t.cli("new", "--json", "x")).stdout)).toEqual({ threadId: "thr_new", quiet: true, role: "coordinator" });
  });

  it("refuses an unknown role", async () => {
    const t = setup();
    expect((await t.cli("new", "--role", "boss", "x")).exitCode).not.toBe(0);
    expect((await t.cli("role", "set", "boss")).exitCode).not.toBe(0);
    expect(t.spawned).toEqual([]);
    expect(t.metadata.get(THREAD)).toEqual({ quiet: true });
  });

  it("sets and shows the role beside quiet mode, and quiet mode off and on keeps it", async () => {
    const t = setup();
    expect((await t.cli("role", "show")).stdout).toBe(`${THREAD}: role none\n`);
    const set = await t.cli("role", "set", "coordinator");
    expect(set.stdout).toContain(`Role of ${THREAD} is coordinator.`);
    expect(set.stdout).toContain("session next starts or resumes");
    expect(t.metadata.get(THREAD)).toEqual({ quiet: true, role: "coordinator" });

    await t.cli("off");
    expect(t.metadata.get(THREAD)).toEqual({ role: "coordinator" });
    expect((await t.cli("role", "show")).stdout).toContain("inactive: quiet mode is off");
    await t.cli("on");
    expect(JSON.parse((await t.cli("role", "show", "--json")).stdout)).toEqual({ threadId: THREAD, role: "coordinator", quiet: true });

    expect(await t.harness.callRpc("coordinatorThreads", { threadIds: [THREAD, "thr_other"] })).toEqual({ coordinator: [THREAD] });
    await t.harness.callRpc("setRole", { threadId: THREAD, role: "none" });
    expect(t.metadata.get(THREAD)).toEqual({ quiet: true });
    expect((await t.cli("role", "set", "coordinator", "thr_other")).stdout).toContain("Quiet mode is off for this thread");
    expect(t.metadata.get("thr_other")).toEqual({ role: "coordinator" });
  });
});

describe("cleanup", () => {
  it("deletes a thread's messages with the thread", async () => {
    const t = setup();
    await t.send({ text: "one" });
    await t.harness.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: THREAD }) } as never);
    expect((await t.cli("status", "--json")).stdout).toContain('"messages":0');
  });
});

describe("activity", () => {
  const bash = (seq: number, id: string, description: string, type: FakeEvent["type"] = "item/started"): FakeEvent => ({
    seq,
    type,
    turnId: "turn_1",
    item: { type: "commandExecution", id, command: "sleep 15", cwd: "/w", description, status: type === "item/started" ? "inProgress" : "completed", approvalStatus: null },
  });

  it("reports the command in flight while the agent works", async () => {
    const t = setup();
    t.live.events = [bash(1, "c1", "Waiting through step 1 of 20"), bash(2, "c1", "Waiting through step 1 of 20", "item/completed"), bash(3, "c2", "Waiting through step 2 of 20")];
    expect(await t.activity()).toEqual({ threadId: THREAD, activity: { kind: "tool", text: "Waiting through step 2 of 20" } });
  });

  it("names the running workers once the thread is idle", async () => {
    const t = setup();
    t.live.status = "idle";
    t.live.children = [
      { id: "thr_w1", title: "web", status: "active" },
      { id: "thr_w2", title: "api", status: "idle" },
      { id: "thr_w3", title: "docs", status: "active" },
    ];
    expect((await t.activity()).activity).toEqual({ kind: "workers", text: "Waiting on 2 workers: web, docs" });
  });

  it("publishes a changed line after bb records events, and stays quiet when nothing changed", async () => {
    const t = setup();
    t.live.events = [bash(1, "c1", "Waiting through step 1 of 20")];
    const thread = makeThreadResponse({ id: THREAD, projectId: PROJECT, status: "active" });
    const published = () => t.harness.realtimeSignals.filter((signal) => signal.channel === "activity");
    await t.harness.behavior.emitThreadEvent("experimental_thread.events", { thread, sequence: 1 } as never);
    await vi.waitFor(() => expect(published()).toHaveLength(1));
    expect(published()[0]?.payload).toEqual({ threadId: THREAD, activity: { kind: "tool", text: "Waiting through step 1 of 20" } });
    await t.harness.behavior.emitThreadEvent("experimental_thread.events", { thread, sequence: 2 } as never);
    await vi.waitFor(() => expect(t.live.eventReads).toBe(2));
    expect(published()).toHaveLength(1);
    t.live.events.push(bash(2, "c1", "Waiting through step 1 of 20", "item/completed"));
    await t.harness.behavior.emitThreadEvent("experimental_thread.events", { thread, sequence: 3 } as never);
    await vi.waitFor(() => expect(published()).toHaveLength(2));
    expect(published()[1]?.payload).toEqual({ threadId: THREAD, activity: null });
  });

  it("updates a quiet parent when one of its workers starts or stops", async () => {
    const t = setup();
    t.live.status = "idle";
    t.live.children = [{ id: "thr_w1", title: "web", status: "active" }];
    const worker = makeThreadResponse({ id: "thr_w1", projectId: PROJECT, parentThreadId: THREAD, status: "active" });
    await t.harness.behavior.emitThreadEvent("thread.active", { thread: worker } as never);
    await vi.waitFor(() =>
      expect(t.harness.realtimeSignals).toContainEqual({ channel: "activity", payload: { threadId: THREAD, activity: { kind: "workers", text: "Waiting on 1 worker: web" } } }),
    );
  });

  it("leaves archived workers out of the line", async () => {
    const t = setup();
    t.live.status = "idle";
    t.live.children = [
      { id: "thr_w1", title: "web", status: "active" },
      { id: "thr_w2", title: "old", status: "active", archivedAt: 5 },
    ];
    expect((await t.activity()).activity).toEqual({ kind: "workers", text: "Waiting on 1 worker: web" });
  });

  it("answers with no line when bb is slow, and the feed does not wait for it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const t = setup();
      t.live.hangGet = true;
      const activity = t.activity();
      expect((await t.feed()).quiet).toBe(true);
      await vi.advanceTimersByTimeAsync(ACTIVITY_TIMEOUT_MS);
      expect(await activity).toEqual({ threadId: THREAD, activity: null });
      expect(t.harness.logEntries.filter((entry) => entry.level === "warn")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a worker bb no longer has without a warning", async () => {
    const t = setup();
    t.live.missing.add("thr_gone");
    const worker = makeThreadResponse({ id: "thr_gone", projectId: PROJECT, parentThreadId: THREAD, status: "idle" });
    await t.harness.behavior.emitThreadEvent("thread.archived", { thread: worker } as never);
    await vi.waitFor(() => expect(t.harness.realtimeSignals.filter((signal) => signal.channel === "activity")).toHaveLength(1));
    expect(t.harness.logEntries.filter((entry) => entry.level === "warn")).toEqual([]);
  });

  it("reads whether a thread is quiet once, not on every event", async () => {
    const t = setup({ quiet: false });
    let reads = 0;
    const read = t.harness.behavior;
    const thread = makeThreadResponse({ id: "thr_other", projectId: PROJECT });
    const original = t.metadata.get.bind(t.metadata);
    t.metadata.get = (threadId: string) => {
      if (threadId === "thr_other") reads++;
      return original(threadId);
    };
    for (let sequence = 1; sequence <= 3; sequence++) await read.emitThreadEvent("experimental_thread.events", { thread, sequence } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads).toBe(1);
  });

  it("sends nothing for a thread that is not quiet", async () => {
    const t = setup({ quiet: false });
    t.live.events = [bash(1, "c1", "Waiting")];
    expect((await t.activity()).activity).toBeNull();
    await t.harness.behavior.emitThreadEvent("experimental_thread.events", { thread: makeThreadResponse({ id: THREAD, projectId: PROJECT }), sequence: 1 } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(t.harness.realtimeSignals.filter((signal) => signal.channel === "activity")).toEqual([]);
  });
});

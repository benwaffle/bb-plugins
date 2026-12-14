import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import type { Note } from "./contract.js";
import { MAX_NOTES, createStore, effectiveEnabled, sameTopic, sumUsage } from "./store.js";

function memoryKv(): PluginKvStorage {
  const rows = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => structuredClone(rows.get(key)) as T | undefined,
    set: async (key, value) => void rows.set(key, structuredClone(value)),
    delete: async (key) => void rows.delete(key),
    list: async (prefix = "") => [...rows.keys()].filter((key) => key.startsWith(prefix)),
  };
}

let counter = 0;
function note(overrides: Partial<Note> = {}): Note {
  counter += 1;
  return {
    id: `n${counter}`,
    threadId: "thr_a",
    projectId: "proj_a",
    tag: "heads_up",
    text: "A retry could charge a customer twice.",
    topic: "payment retry double charge",
    status: "shown",
    createdAt: counter,
    explanation: null,
    ...overrides,
  };
}

describe("sameTopic", () => {
  it("matches the same concern worded slightly differently", () => {
    expect(sameTopic("payment retry double charge", "payment retries can double charge")).toBe(true);
    expect(sameTopic("Payment retry, double charge", "payment retry double charge")).toBe(true);
  });

  it("keeps different concerns apart", () => {
    expect(sameTopic("payment retry double charge", "api token written to logs")).toBe(false);
    expect(sameTopic("migration drops user column", "payment retry double charge")).toBe(false);
  });
});

describe("store", () => {
  it("shows one note per thread: a new one expires the old", async () => {
    const store = createStore(memoryKv());
    const first = await store.addNote(note());
    const second = await store.addNote(note({ topic: "api token in logs" }));
    expect((await store.shownNote("thr_a"))?.id).toBe(second.id);
    expect((await store.note(first.id))?.status).toBe("expired");
  });

  it("remembers known and discussed topics but not dismissed ones", async () => {
    const store = createStore(memoryKv(), () => 42);
    const a = await store.addNote(note({ threadId: "t1", topic: "alpha topic here" }));
    const b = await store.addNote(note({ threadId: "t2", topic: "beta topic here" }));
    const c = await store.addNote(note({ threadId: "t3", topic: "gamma topic here" }));
    await store.resolve(a.id, "known");
    await store.resolve(b.id, "discussed");
    await store.resolve(c.id, "dismissed");
    expect((await store.known()).map((entry) => entry.topic)).toEqual(["beta topic here", "alpha topic here"]);
    // Dismissed topics still count as recent, so they are not raised again soon.
    expect(await store.isRepeat("gamma topic here")).toBe(true);
    expect(await store.isRepeat("delta topic here")).toBe(false);
  });

  it("sends known topics and recent notes back to the check", async () => {
    const store = createStore(memoryKv());
    const shown = await store.addNote(note());
    await store.resolve(shown.id, "known");
    const memory = await store.promptMemory();
    expect(memory.knownTopics).toEqual(["payment retry double charge"]);
    expect(memory.recentNotes).toEqual([{ topic: "payment retry double charge", text: shown.text }]);
  });

  it("caps the notes it keeps", async () => {
    const store = createStore(memoryKv());
    for (let index = 0; index < MAX_NOTES + 5; index += 1) {
      await store.addNote(note({ threadId: `t${index}`, topic: `topic number ${index}` }));
    }
    expect(await store.notes()).toHaveLength(MAX_NOTES);
  });

  it("serializes concurrent writes so none is lost", async () => {
    const store = createStore(memoryKv());
    await Promise.all(Array.from({ length: 10 }, (_, index) => store.addNote(note({ threadId: `t${index}`, topic: `topic ${index} words` }))));
    expect(await store.notes()).toHaveLength(10);
  });

  it("forgets a topic by label or note id, so it may come back", async () => {
    const store = createStore(memoryKv());
    const shown = await store.addNote(note());
    await store.resolve(shown.id, "known");
    expect(await store.forget("payment retries double charge")).toBe(2);
    expect(await store.isRepeat("payment retry double charge")).toBe(false);
    const again = await store.addNote(note({ topic: "api token in logs" }));
    await store.resolve(again.id, "dismissed");
    expect(await store.forget(again.id)).toBe(1);
  });

  it("keeps overrides and drops a thread's on delete", async () => {
    const store = createStore(memoryKv());
    await store.setOverride("project", "proj_a", false);
    await store.setOverride("thread", "thr_a", true);
    expect(await store.overrides()).toEqual({ projects: { proj_a: false }, threads: { thr_a: true } });
    await store.dropThread("thr_a");
    expect((await store.overrides()).threads).toEqual({});
    await store.setOverride("project", "proj_a", null);
    expect((await store.overrides()).projects).toEqual({});
  });
});

describe("effectiveEnabled", () => {
  const overrides = { projects: { p_off: false, p_on: true }, threads: { t_on: true, t_off: false } };
  it("prefers the thread, then the project, then the global setting", () => {
    expect(effectiveEnabled(overrides, true, "t_on", "p_off")).toEqual({ enabled: true, source: "thread" });
    expect(effectiveEnabled(overrides, true, "t_off", "p_on")).toEqual({ enabled: false, source: "thread" });
    expect(effectiveEnabled(overrides, true, "t_x", "p_off")).toEqual({ enabled: false, source: "project" });
    expect(effectiveEnabled(overrides, false, "t_x", "p_on")).toEqual({ enabled: true, source: "project" });
    expect(effectiveEnabled(overrides, false, "t_x", "p_x")).toEqual({ enabled: false, source: "global" });
  });
});

describe("sumUsage", () => {
  it("adds up recorded usage and skips failed checks", () => {
    const usage = { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, costUsd: 0.5 };
    const base = { threadId: "t", at: 0, kind: "check" as const, model: "m", durationMs: 1, transcriptChars: 1, error: null };
    expect(sumUsage([{ ...base, outcome: "none", usage }, { ...base, outcome: "none", usage }, { ...base, outcome: "error", usage: null }])).toEqual({
      inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 6, cacheCreationInputTokens: 8, costUsd: 1, count: 2,
    });
  });
});

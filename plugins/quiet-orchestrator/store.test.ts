import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import type { UserMessage } from "./contract.js";
import { MAX_MESSAGES_PER_THREAD, createStore } from "./store.js";

function memoryKv(): PluginKvStorage & { rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>();
  return {
    rows,
    get: async <T>(key: string) => rows.get(key) as T | undefined,
    set: async (key, value) => void rows.set(key, structuredClone(value)),
    delete: async (key) => void rows.delete(key),
    list: async (prefix = "") => [...rows.keys()].filter((key) => key.startsWith(prefix)),
  };
}

const message = (id: string, createdAt: number, threadId = "thr_1"): UserMessage => ({ id, threadId, createdAt, kind: "markdown", text: id });

describe("store", () => {
  it("returns a thread's messages oldest first, separate from other threads", async () => {
    const store = createStore(memoryKv());
    await store.add(message("b", 20));
    await store.add(message("a", 3));
    await store.add(message("x", 5, "thr_2"));
    expect((await store.messages("thr_1")).map((entry) => entry.id)).toEqual(["a", "b"]);
    expect((await store.messages("thr_2")).map((entry) => entry.id)).toEqual(["x"]);
  });

  it("drops the oldest messages past the per-thread limit", async () => {
    const kv = memoryKv();
    const store = createStore(kv);
    for (let index = 0; index < MAX_MESSAGES_PER_THREAD + 2; index += 1) await store.add(message(`m${index}`, index));
    const kept = await store.messages("thr_1");
    expect(kept).toHaveLength(MAX_MESSAGES_PER_THREAD);
    expect(kept[0]?.id).toBe("m2");
  });

  it("updates a stored message in place and refuses an unknown one", async () => {
    const store = createStore(memoryKv());
    const decision: UserMessage = { id: "d", threadId: "thr_1", createdAt: 1, kind: "decision", text: "?", options: ["a", "b"], answer: null };
    await store.add(decision);
    expect(await store.update({ ...decision, answer: "b" })).toBe(true);
    expect(await store.messages("thr_1")).toEqual([{ ...decision, answer: "b" }]);
    expect(await store.update({ ...decision, id: "other" })).toBe(false);
  });

  it("skips rows that no longer parse", async () => {
    const kv = memoryKv();
    const store = createStore(kv);
    await store.add(message("ok", 1));
    kv.rows.set("msg/thr_1/000000000000002-bad", { kind: "nonsense" });
    expect((await store.messages("thr_1")).map((entry) => entry.id)).toEqual(["ok"]);
  });

  it("deletes one thread's messages", async () => {
    const store = createStore(memoryKv());
    await store.add(message("a", 1));
    await store.add(message("x", 1, "thr_2"));
    await store.deleteThread("thr_1");
    expect(await store.messages("thr_1")).toEqual([]);
    expect(await store.messages("thr_2")).toHaveLength(1);
  });

  it("keeps project instructions and clears empty ones", async () => {
    const store = createStore(memoryKv());
    await store.setProjectInstructions("proj_a", "  Delegate.  ");
    await store.setProjectInstructions("proj_b", "Report daily.");
    await store.setProjectInstructions("proj_b", "   ");
    expect(await store.projectInstructions()).toEqual(new Map([["proj_a", "Delegate."]]));
  });

  it("keeps a thread's prompt index, ignores one that does not parse, and deletes it with the thread", async () => {
    const kv = memoryKv();
    const store = createStore(kv);
    expect(await store.promptIndex("thr_1")).toBeNull();
    const index = { "m1@3": { id: "m1", createdAt: 1, text: "go", attachments: 0 }, "m2@9": null };
    await store.setPromptIndex("thr_1", index);
    expect(await store.promptIndex("thr_1")).toEqual(index);
    kv.rows.set("prompts/thr_2", { "m1@3": { id: 5 } });
    expect(await store.promptIndex("thr_2")).toBeNull();
    await store.deleteThread("thr_1");
    expect(await store.promptIndex("thr_1")).toBeNull();
  });
});

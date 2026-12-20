import { appendFile, lstat, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { join } from "node:path";
import type { ExperimentalHostWatchListener } from "@get-bb/plugin-sdk/host";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { frozenJson, frozenValueSource } from "./client.js";
import { createHostEntry, threadStorageBase, type HostEntryOptions } from "./host.js";
import { DONE_GRACE_MS, MAX_KEY_AGE_MS, MAX_STREAMS_PER_RUN, REVOKED_RECORD_TTL_MS } from "./runs.js";
import plugin from "./server.js";

const HOST = "host-1";
const THREAD = "thr_test";

let base: string;
let root: string;
let listeners: Map<string, ExperimentalHostWatchListener>;
let disposedWatches: number;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "live-feed-server-"));
  root = join(base, "thread-storage", THREAD);
  await mkdir(root, { recursive: true });
  listeners = new Map();
  disposedWatches = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(base, { recursive: true, force: true });
});

/**
 * A fake plugin host whose host RPC runs the real host entry against a temp
 * directory. File watches are recorded so a test can deliver a change the
 * way the daemon's native watcher does.
 */
async function load(hostOptions?: HostEntryOptions) {
  const entry = createHostEntry(hostOptions);
  const lifecycle = new AbortController();
  // eslint-disable-next-line prefer-const
  let fake: ReturnType<typeof createFakePluginHost>;
  fake = createFakePluginHost({
    pluginId: "live-feed",
    sdk: { threads: { storageLocation: async () => ({ hostId: HOST, storageRootPath: root }) } },
    experimental_callHostRpc: async (call) => {
      const handler = entry.handlers[call.method as keyof typeof entry.handlers] as (
        input: unknown,
        context: unknown,
      ) => Promise<unknown>;
      return await handler(call.input, {
        signal: call.signal ?? new AbortController().signal,
        lifecycle: { signal: lifecycle.signal },
        experimental_paths: { dataDir: hostDataDir(), tempDir: base },
        experimental_emitSignal: (name: string, payload: unknown) =>
          fake.harness.experimental_emitHostSignal(HOST, name, payload),
        experimental_watch: async (options: { rootPath: string }, listener: ExperimentalHostWatchListener) => {
          listeners.set(options.rootPath, listener);
          return {
            dispose: async () => {
              disposedWatches += 1;
              listeners.delete(options.rootPath);
            },
          };
        },
        experimental_retainWorker: () => ({ dispose: async () => {} }),
      });
    },
  });
  await plugin(fake.bb);
  const harness = fake.harness;
  return {
    harness,
    cli: (...argv: string[]) => harness.runCli(argv, { threadId: THREAD }),
    async touch() {
      for (const [rootPath, listener] of listeners) {
        await listener({ kind: "changed", changes: [{ path: join(rootPath, "x.jsonl"), type: "update" }] });
        await listener({ kind: "changed", changes: [{ path: join(rootPath, "build.jsonl"), type: "update" }] });
      }
      await settle();
    },
    stop: async () => {
      lifecycle.abort();
      await entry.dispose?.();
    },
  };
}

/** A daemon data directory laid out as bb does: plugins/<id>/host-data beside thread-storage. */
const hostDataDir = () => join(base, "plugins", "live-feed", "host-data");

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function keyOf(client: string): string {
  const match = /"key":"([A-Za-z0-9_-]{43})"/.exec(client);
  if (match === null) throw new Error("no key in client");
  return match[1]!;
}

async function initRun(cli: (...argv: string[]) => Promise<{ exitCode: number; stdout: string }>, run = "build") {
  const result = await cli("init", run);
  expect(result.exitCode).toBe(0);
  const client = await readFile(join(root, "live", `${run}.live.js`), "utf8");
  return { result, client, key: keyOf(client) };
}

interface Frame {
  event: string;
  id?: number;
  data?: string;
}

/** Reads SSE frames off a response as they arrive. */
function frames(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const seen: Frame[] = [];
  let buffer = "";
  let ended = false;
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let split: number;
      while ((split = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        const frame: Frame = { event: "message" };
        let isFrame = false;
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) (frame.event = line.slice(7)), (isFrame = true);
          else if (line.startsWith("id: ")) frame.id = Number(line.slice(4));
          else if (line.startsWith("data: ")) (frame.data = line.slice(6)), (isFrame = true);
        }
        if (isFrame) seen.push(frame);
      }
    }
    ended = true;
  })();
  return {
    seen,
    get ended() {
      return ended;
    },
    async until(predicate: (frames: Frame[]) => boolean, timeoutMs = 2000) {
      const start = Date.now();
      while (!predicate(seen)) {
        if (Date.now() - start > timeoutMs) throw new Error(`timed out; saw ${JSON.stringify(seen)}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    cancel: async () => {
      await reader.cancel();
      await pump.catch(() => {});
    },
  };
}

const streamUrl = (key: string, run = "build", thread = THREAD) =>
  `/stream?thread=${thread}&run=${run}&key=${encodeURIComponent(key)}`;

describe("bb live init", () => {
  it("creates the feed and a client that carries the key, without printing the key", async () => {
    const { cli } = await load();
    const { result, client, key } = await initRun(cli);
    expect(result.stdout).toContain("live/build.jsonl");
    expect(result.stdout).toContain('::inline-vis{source="thread-storage" file="live/build.html"}');
    expect(result.stdout).not.toContain(key);
    expect(client).toContain("/api/v1/plugins/live-feed/http/stream");
    expect((await lstat(join(root, "live", "build.jsonl"))).isFile()).toBe(true);
  });

  it("rejects bad run names and refuses a symlinked live directory", async () => {
    const { cli } = await load();
    expect((await cli("init", "../escape")).exitCode).toBe(1);
    await rm(join(root, "live"), { recursive: true, force: true });
    const elsewhere = await mkdtemp(join(tmpdir(), "live-feed-elsewhere-"));
    await symlink(elsewhere, join(root, "live"));
    const result = await cli("init", "build");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/plain directory/);
    await rm(elsewhere, { recursive: true, force: true });
  });

  it("needs a thread", async () => {
    const { harness } = await load();
    const result = await harness.runCli(["init", "build"], {});
    expect(result.exitCode).toBe(1);
  });
});

describe("bb live page", () => {
  it("puts the client inline, refreshes it on a new key, and freezes it when the run ends", async () => {
    const { cli } = await load();
    const { key } = await initRun(cli);
    const page = join(root, "live", "build.html");
    await writeFile(page, '<div id="out"></div>\n<script src="build.live.js"></script>\n<script>bbLive.subscribe({})</script>\n');
    await symlink(page, join(root, "live", "linked.html"));

    const inlined = await cli("page", "build");
    expect(inlined.exitCode).toBe(0);
    expect(inlined.stdout).toContain("build.html");
    expect(inlined.stdout).toContain("linked.html: not a regular file");
    expect(inlined.stdout).not.toContain(key);
    let html = await readFile(page, "utf8");
    expect(html).not.toContain("build.live.js");
    expect(html).toContain('<script data-bb-live="build">');
    expect(html).toContain(key);
    expect(html).toContain("<script>bbLive.subscribe({})</script>");
    expect((await cli("page", "build")).stdout).toMatch(/no page/);

    const { key: second } = await initRun(cli);
    html = await readFile(page, "utf8");
    expect(html).toContain(second);
    expect(html).not.toContain(key);

    await appendFile(join(root, "live", "build.jsonl"), '{"n":1}\n');
    expect((await cli("revoke", "build")).exitCode).toBe(0);
    html = await readFile(page, "utf8");
    expect(html).not.toContain(second);
    expect(html).not.toContain("EventSource");
    expect(html).toContain(frozenValueSource(frozenJson({ id: 1, data: { n: 1 } })).slice('JSON.parse("'.length, -'")'.length));
    expect(html.match(/data-bb-live/g)).toHaveLength(1);
  });

  it("fails fast when the feed is a named pipe", async () => {
    const { cli } = await load();
    await initRun(cli);
    const feed = join(root, "live", "build.jsonl");
    await rm(feed);
    await promisify(execFile)("mkfifo", [feed]);
    expect((await cli("send", "build", '{"n":1}')).exitCode).toBe(1);
    expect((await cli("init", "build")).exitCode).toBe(1);
  }, 5000);

  it("says so when the client is not a regular file", async () => {
    const { cli } = await load();
    await initRun(cli);
    const clientFile = join(root, "live", "build.live.js");
    await rm(clientFile);
    await mkdir(clientFile);
    const result = await cli("page", "build");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/not a regular file/);
  });

  it("needs a run with a client file", async () => {
    const { cli } = await load();
    expect((await cli("page", "missing")).exitCode).toBe(1);
  });
});

describe("stream route", () => {
  it("refuses a wrong, missing or other run's key with the same 404", async () => {
    const { harness, cli } = await load();
    const { key } = await initRun(cli, "build");
    const other = await initRun(cli, "other");
    const responses = await Promise.all([
      harness.fetchHttp("GET", streamUrl("A".repeat(43))),
      harness.fetchHttp("GET", "/stream?thread=thr_test&run=build"),
      harness.fetchHttp("GET", streamUrl(other.key, "build")),
      harness.fetchHttp("GET", streamUrl(key, "build", "thr_other")),
      harness.fetchHttp("GET", streamUrl(key, "../build")),
      harness.fetchHttp("GET", streamUrl(key, "build", "../thr_test")),
      harness.fetchHttp("GET", streamUrl(key, "build", "THR_TEST")),
      harness.fetchHttp("GET", streamUrl(key, "build", "thr_test%2F..%2Fthr_test")),
      harness.fetchHttp("GET", streamUrl(key, "build", "")),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(404);
      const body = await response.text();
      expect(body).not.toContain(key);
    }
  });

  it("replays history, then streams appended lines as the watcher reports them", async () => {
    const { harness, cli, touch } = await load();
    const { key } = await initRun(cli);
    await appendFile(join(root, "live", "build.jsonl"), '{"pct":10}\n{"pct":20}\n');

    const response = await harness.fetchHttp("GET", streamUrl(key));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
    expect(response.headers.get("cache-control")).toContain("no-transform");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
    const stream = frames(response);
    await stream.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    expect(stream.seen.filter((frame) => frame.event === "message")).toEqual([
      { event: "message", id: 1, data: '{"pct":10}' },
      { event: "message", id: 2, data: '{"pct":20}' },
    ]);

    await appendFile(join(root, "live", "build.jsonl"), '{"pct":30}\n');
    await touch();
    await stream.until((seen) => seen.some((frame) => frame.id === 3));
    expect(stream.seen.at(-1)).toEqual({ event: "message", id: 3, data: '{"pct":30}' });
    await stream.cancel();
  });

  it("refuses a key once it is 24 hours old, and revokes the run", async () => {
    const { harness, cli } = await load();
    const { key } = await initRun(cli);
    expect((await harness.fetchHttp("GET", streamUrl(key))).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + MAX_KEY_AGE_MS);
    try {
      expect((await harness.fetchHttp("GET", streamUrl(key))).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(async () => {
      expect((await cli("status", "build")).stdout).toMatch(/ended/);
      expect(await readFile(join(root, "live", "build.live.js"), "utf8")).not.toContain(key);
    });
  });

  it("pushes appends from a writer that keeps the feed open", async () => {
    const { harness, cli } = await load();
    const { key } = await initRun(cli);
    const stream = frames(await harness.fetchHttp("GET", streamUrl(key)));
    await stream.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    // No touch(): the directory watcher stays silent, as macOS's native
    // watcher does until the writer closes the file.
    const writer = await open(join(root, "live", "build.jsonl"), "a");
    try {
      await writer.write('{"n":1}\n');
      await stream.until((seen) => seen.some((frame) => frame.id === 1), 1000);
      await writer.write('{"n":2}\n');
      await stream.until((seen) => seen.some((frame) => frame.id === 2), 1000);
    } finally {
      await writer.close();
    }
    await stream.cancel();
  });

  it("resumes a page that is ahead of the watch without a false reset", async () => {
    const { harness, cli } = await load({ watchFeedFile: false });
    const { key } = await initRun(cli);
    const first = frames(await harness.fetchHttp("GET", streamUrl(key)));
    await first.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    // Neither watcher reports these lines, so the server has not seen them.
    await appendFile(join(root, "live", "build.jsonl"), '{"n":1}\n{"n":2}\n{"n":3}\n');
    const second = frames(await harness.fetchHttp("GET", streamUrl(key), { headers: { "Last-Event-ID": "2" } }));
    await second.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    expect(second.seen.some((frame) => frame.event === "reset")).toBe(false);
    expect(second.seen.filter((frame) => frame.event === "message").map((frame) => frame.id)).toEqual([3]);
    await first.until((seen) => seen.some((frame) => frame.id === 3));
    await Promise.all([first.cancel(), second.cancel()]);
  });

  it("resumes after Last-Event-ID instead of replaying from the start", async () => {
    const { harness, cli } = await load();
    const { key } = await initRun(cli);
    await appendFile(join(root, "live", "build.jsonl"), '{"n":1}\n{"n":2}\n{"n":3}\n');
    const response = await harness.fetchHttp("GET", streamUrl(key), { headers: { "Last-Event-ID": "2" } });
    const stream = frames(response);
    await stream.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    expect(stream.seen.filter((frame) => frame.event === "message").map((frame) => frame.id)).toEqual([3]);
    await stream.cancel();
  });

  it("tells pages about a reset when the feed is emptied", async () => {
    const { harness, cli, touch } = await load();
    const { key } = await initRun(cli);
    const feed = join(root, "live", "build.jsonl");
    await appendFile(feed, '{"n":1}\n{"n":2}\n');
    const stream = frames(await harness.fetchHttp("GET", streamUrl(key)));
    await stream.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    await writeFile(feed, '{"again":1}\n');
    await touch();
    await stream.until((seen) => seen.some((frame) => frame.event === "reset") && seen.at(-1)?.id === 1);
    await stream.cancel();
  });

  it("ends the stream on done, then revokes the key after the grace period and freezes the page", async () => {
    const { harness, cli, touch } = await load();
    const { key } = await initRun(cli);
    const stream = frames(await harness.fetchHttp("GET", streamUrl(key)));
    await stream.until((seen) => seen.some((frame) => frame.event === "caught-up"));

    expect((await cli("send", "build", '{"pct":100}')).exitCode).toBe(0);
    expect((await cli("done", "build", '{"seconds":3}')).exitCode).toBe(0);
    await touch();
    await stream.until(() => stream.ended);
    expect(stream.seen.filter((frame) => frame.id !== undefined).map((frame) => frame.event)).toEqual(["message", "done"]);

    expect((await cli("status", "build")).stdout).toContain("finished");
    // The hourly sweep revokes runs whose grace period has passed.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + DONE_GRACE_MS + 1000);
    await harness.runSchedule("sweep-expired");
    vi.useRealTimers();

    const client = await readFile(join(root, "live", "build.live.js"), "utf8");
    expect(client).not.toContain("EventSource");
    expect(client).not.toContain(key);
    expect(client).toContain(frozenValueSource(frozenJson({ seconds: 3 })).slice('JSON.parse("{'.length, -'}")'.length));
    expect((await harness.fetchHttp("GET", streamUrl(key))).status).toBe(404);
    expect((await cli("send", "build", "{}")).exitCode).toBe(1);
    expect((await cli("status", "build")).stdout).toContain("ended");

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + REVOKED_RECORD_TTL_MS + DONE_GRACE_MS + 2000);
    await harness.runSchedule("sweep-expired");
    vi.useRealTimers();
    expect((await cli("status", "build")).exitCode).toBe(1);
  });

  it("caps concurrent pages per run and stops watching when the last page leaves", async () => {
    const { harness, cli } = await load();
    const { key } = await initRun(cli);
    const open = [];
    for (let i = 0; i < MAX_STREAMS_PER_RUN; i += 1) {
      const response = await harness.fetchHttp("GET", streamUrl(key));
      expect(response.status).toBe(200);
      open.push(frames(response));
    }
    expect((await harness.fetchHttp("GET", streamUrl(key))).status).toBe(429);
    await Promise.all(open.map((stream) => stream.until((seen) => seen.some((frame) => frame.event === "caught-up"))));
    expect(listeners.size).toBe(1);
    for (const stream of open) await stream.cancel();
    await settle();
    expect(listeners.size).toBe(0);
    expect(disposedWatches).toBe(1);
  });

  it("revokes a thread's runs when the thread is archived", async () => {
    const { harness, cli } = await load();
    const { key } = await initRun(cli);
    const stream = frames(await harness.fetchHttp("GET", streamUrl(key)));
    await stream.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    await harness.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: THREAD }) });
    await stream.until(() => stream.ended);
    expect(stream.seen.some((frame) => frame.event === "revoked")).toBe(true);
    expect((await harness.fetchHttp("GET", streamUrl(key))).status).toBe(404);
    expect(await readFile(join(root, "live", "build.live.js"), "utf8")).not.toContain(key);
  });

  it("watches again with the same cursor after the host worker restarts", async () => {
    const { harness, cli, touch } = await load();
    const { key } = await initRun(cli);
    const stream = frames(await harness.fetchHttp("GET", streamUrl(key)));
    await stream.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    listeners.clear();
    await harness.experimental_emitHostWorkerExit(HOST);
    await settle();
    expect(listeners.size).toBe(1);
    await appendFile(join(root, "live", "build.jsonl"), '{"after":"restart"}\n');
    await touch();
    await stream.until((seen) => seen.some((frame) => frame.id === 1));
    await stream.cancel();
  });

  it("fills a gap from the file when a pushed batch goes missing", async () => {
    const { harness, cli } = await load();
    const { key } = await initRun(cli);
    const stream = frames(await harness.fetchHttp("GET", streamUrl(key)));
    await stream.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    await appendFile(join(root, "live", "build.jsonl"), '{"n":1}\n{"n":2}\n{"n":3}\n');
    const watchCall = harness.experimental_hostRpcCalls.find((call) => call.method === "watch")!;
    const { watchId } = watchCall.input as { watchId: string };
    // Deliver only line 3, as if the batch carrying lines 1 and 2 was lost.
    await harness.experimental_emitHostSignal(HOST, "events", {
      watchId,
      events: [{ id: 3, data: '{"n":3}', done: false }],
      cursor: { offset: 24, line: 3 },
      reset: false,
      capped: false,
    });
    await stream.until((seen) => seen.filter((frame) => frame.event === "message").length === 3);
    expect(stream.seen.filter((frame) => frame.event === "message").map((frame) => frame.id)).toEqual([1, 2, 3]);
    await stream.cancel();
  });

  it("fills a gap larger than one host read in batches the contract allows", async () => {
    const { harness, cli } = await load();
    const { key } = await initRun(cli);
    const stream = frames(await harness.fetchHttp("GET", streamUrl(key)));
    await stream.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    const total = 12_000;
    await appendFile(join(root, "live", "build.jsonl"), Array.from({ length: total }, (_, i) => `{"n":${i + 1}}`).join("\n") + "\n");
    const { watchId } = harness.experimental_hostRpcCalls.find((call) => call.method === "watch")!.input as { watchId: string };
    await harness.experimental_emitHostSignal(HOST, "events", {
      watchId,
      events: [{ id: total, data: `{"n":${total}}`, done: false }],
      cursor: { offset: 0, line: total },
      reset: false,
      capped: false,
    });
    await stream.until((seen) => seen.filter((frame) => frame.event === "message").length === total, 10_000);
    const reads = harness.experimental_hostRpcCalls.filter((call) => call.method === "read").map((call) => (call.input as { maxEvents: number }).maxEvents);
    expect(Math.max(...reads)).toBeLessThanOrEqual(10_000);
    await stream.cancel();
  });

  it("falls back to polling when the watcher reports nothing", async () => {
    const { harness, cli, stop } = await load({ safetyCheckMs: 20, fallbackPollMs: 10, watchFeedFile: false });
    const { key } = await initRun(cli);
    const stream = frames(await harness.fetchHttp("GET", streamUrl(key)));
    await stream.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    // No touch() and no file watcher: nothing reports the appends.
    await appendFile(join(root, "live", "build.jsonl"), '{"via":"fallback"}\n');
    await stream.until((seen) => seen.some((frame) => frame.id === 1), 2000);
    await appendFile(join(root, "live", "build.jsonl"), '{"via":"fallback","n":2}\n');
    await stream.until((seen) => seen.some((frame) => frame.id === 2), 2000);
    await stream.cancel();
    await stop();
  });

  it("closes every stream and watch when the plugin is disposed", async () => {
    const { harness, cli, stop } = await load();
    const { key } = await initRun(cli);
    const stream = frames(await harness.fetchHttp("GET", streamUrl(key)));
    await stream.until((seen) => seen.some((frame) => frame.event === "caught-up"));
    await harness.dispose();
    await stream.until(() => stream.ended);
    await settle();
    expect(listeners.size).toBe(0);
    await stop();
  });
});

describe("host entry confinement", () => {
  const entry = createHostEntry();
  const call = (method: "init" | "read", input: Record<string, unknown>) =>
    (entry.handlers[method] as (input: unknown, context: unknown) => Promise<unknown>)(input, {
      experimental_paths: { dataDir: hostDataDir(), tempDir: base },
    });
  const init = (storageRoot: string, thread = THREAD) =>
    call("init", { storageRoot, thread, run: "build", reset: false, client: "" });

  it("refuses any root that is not the named thread's storage directory", async () => {
    await expect(init("/")).rejects.toThrow(/normalized|thread.s storage/);
    await expect(init(base)).rejects.toThrow(/thread's storage/);
    await expect(init(join(base, "thread-storage", "thr_other"))).rejects.toThrow(/thread's storage/);
    await expect(init(root, "thr_other")).rejects.toThrow(/thread's storage/);
    await expect(init(`${root}/../thr_test`)).rejects.toThrow(/normalized/);
    await expect(init(root, "../thr_test")).rejects.toThrow(/thread id/);
    await expect(
      call("read", { storageRoot: "/etc", thread: "thr_etc", run: "passwd", cursor: { offset: 0, line: 0 }, skipThrough: 0, maxEvents: 1 }),
    ).rejects.toThrow(/thread's storage/);
  });

  it("derives thread storage from the host's own data directory", () => {
    expect(threadStorageBase("/d/plugins/live-feed/host-data")).toBe("/d/thread-storage");
    expect(() => threadStorageBase("/d/elsewhere")).toThrow(/layout/);
  });

  it("refuses a root on another data directory even when its shape is right", async () => {
    const other = join(base, "other-daemon", "thread-storage", THREAD);
    await mkdir(other, { recursive: true });
    await expect(init(other)).rejects.toThrow(/on this host/);
  });

  it("catches a symlink higher up the path", async () => {
    const real = join(base, "real-storage");
    await mkdir(join(real, THREAD), { recursive: true });
    await rm(join(base, "thread-storage"), { recursive: true, force: true });
    await symlink(real, join(base, "thread-storage"));
    await expect(init(root)).resolves.toBeDefined();
    // The storage directory itself moved behind a symlink to outside the base.
    await rm(join(real, THREAD), { recursive: true, force: true });
    const outside = join(base, "outside");
    await mkdir(outside);
    await symlink(outside, join(real, THREAD));
    await expect(init(root)).rejects.toThrow(/plain directory|resolves outside/);
  });

  it("refuses a thread storage directory that is a symlink", async () => {
    const elsewhere = join(base, "elsewhere");
    await mkdir(elsewhere);
    const linked = join(base, "thread-storage", "thr_linked");
    await symlink(elsewhere, linked);
    await expect(init(linked, "thr_linked")).rejects.toThrow(/thread storage directory is not a plain directory/);
  });

  it("creates files only under <root>/live", async () => {
    await init(root);
    expect((await lstat(join(root, "live", "build.jsonl"))).isFile()).toBe(true);
    expect((await lstat(join(root, "live", "build.live.js"))).isFile()).toBe(true);
  });
});

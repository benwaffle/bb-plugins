import { describe, expect, it } from "vitest";
import { frozenClientSource, frozenJson, frozenValueSource, liveClientSource } from "./client.js";
import { hashKey, keyMatches, mintKey } from "./keys.js";
import { isRunName, printable, relativeRunFile, requireRunName, runPaths } from "./names.js";
import { controlFrame, eventFrame, openSseStream } from "./sse.js";
import { FROZEN_MAX_BYTES, REPLAY_MAX_BYTES, trimFrozen, trimReplay } from "./runs.js";

describe("printable", () => {
  it("replaces terminal controls, line separators and bidi controls, and keeps other text", () => {
    expect(printable("a\u001b[31mb\u0007c\u009bd\u2028e\u202ef\u2066g\u200fh")).toBe("a?[31mb?c?d?e?f?g?h");
    expect(printable("page é 漢字 😀.html")).toBe("page é 漢字 😀.html");
  });
});

describe("run names", () => {
  it("accepts lowercase letters, digits and dashes up to 64 characters", () => {
    for (const name of ["a", "build", "test-run-2", "x".repeat(64)]) expect(isRunName(name)).toBe(true);
  });

  it("rejects anything else", () => {
    for (const name of ["", "x".repeat(65), "Build", "a/b", "..", "a.b", "a b", "../x", "a\u0000", 3, null]) {
      expect(isRunName(name)).toBe(false);
    }
    expect(() => requireRunName("../etc")).toThrow(/run names use only/);
  });

  it("keeps every run file inside <storage>/live", () => {
    expect(runPaths("/s/thr", "build")).toEqual({
      directory: "/s/thr/live",
      feed: "/s/thr/live/build.jsonl",
      client: "/s/thr/live/build.live.js",
    });
    expect(() => runPaths("relative/root", "build")).toThrow(/absolute/);
    expect(() => runPaths("/s/thr", "../build")).toThrow();
    expect(relativeRunFile("build", "client")).toBe("live/build.live.js");
  });
});

describe("keys", () => {
  it("mints 256-bit keys that are distinct", () => {
    const keys = new Set(Array.from({ length: 50 }, mintKey));
    expect(keys.size).toBe(50);
    for (const key of keys) {
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(key, "base64url")).toHaveLength(32);
    }
  });

  it("matches only the exact key", () => {
    const key = mintKey();
    const hash = hashKey(key);
    expect(keyMatches(key, hash)).toBe(true);
    expect(keyMatches(mintKey(), hash)).toBe(false);
    expect(keyMatches(`${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`, hash)).toBe(false);
    for (const bad of [undefined, null, "", key.slice(1), `${key}x`, 42]) expect(keyMatches(bad, hash)).toBe(false);
  });
});

describe("sse frames", () => {
  it("frames events with their line number as id", () => {
    expect(eventFrame({ id: 3, data: '{"pct":40}', done: false })).toBe('event: message\nid: 3\ndata: {"pct":40}\n\n');
    expect(eventFrame({ id: 4, data: '{"done":true}', done: true })).toBe('event: done\nid: 4\ndata: {"done":true}\n\n');
    expect(eventFrame({ id: 5, skipped: "too-long" })).toBe('event: skipped\nid: 5\ndata: {"reason":"too-long"}\n\n');
    expect(controlFrame("caught-up")).toBe("event: caught-up\ndata: {}\n\n");
  });
});

describe("client source", () => {
  it("resolves the stream URL against its own script src", () => {
    const source = liveClientSource({ streamPath: "/api/v1/plugins/live-feed/http/stream", thread: "thr_1", run: "build", key: "k" });
    expect(source).toContain("script.src");
    expect(source).not.toContain("127.0.0.1");
    expect(source).not.toContain("localhost");
    expect(() => new Function(source)).not.toThrow();
  });

  it("connects to the bb that served the page, even when inline-vis embeds the script", () => {
    const source = liveClientSource({ streamPath: "/api/v1/plugins/live-feed/http/stream", thread: "thr_1", run: "build", key: "k" });
    const connect = (src: string, baseURI: string) => {
      const opened: string[] = [];
      const statuses: string[] = [];
      class FakeEventSource {
        static CLOSED = 2;
        readyState = 0;
        constructor(url: string) {
          opened.push(url);
        }
        addEventListener() {}
        close() {}
      }
      const window: { bbLive?: { subscribe(handlers: object): unknown } } = {};
      new Function("window", "document", "EventSource", source)(window, { currentScript: { src }, baseURI }, FakeEventSource);
      window.bbLive!.subscribe({ onStatus: (status: string) => statuses.push(status) });
      return { opened, statuses };
    };
    const served = "https://box.example.test:8443/api/v1/thread-storage/thr_1/live/build.html";
    expect(connect("https://box.example.test:8443/api/v1/thread-storage/thr_1/live/build.live.js", "about:srcdoc").opened[0]).toBe(
      "https://box.example.test:8443/api/v1/plugins/live-feed/http/stream?thread=thr_1&run=build&key=k",
    );
    expect(connect("data:text/javascript;base64,AAAA", served).opened[0]).toBe(
      "https://box.example.test:8443/api/v1/plugins/live-feed/http/stream?thread=thr_1&run=build&key=k",
    );
    const nowhere = connect("data:text/javascript;base64,AAAA", "about:srcdoc");
    expect(nowhere.opened).toEqual([]);
    expect(nowhere.statuses).toEqual(["connecting", "unavailable"]);
  });

  it("freezes events inline without any network access", () => {
    const source = frozenClientSource("build", [{ id: 1, data: { msg: "</script>" } }, { id: 2, data: { done: true }, done: true }], 1);
    expect(source).not.toContain("EventSource");
    expect(source).not.toContain("</script>");
    expect(() => new Function(source)).not.toThrow();
  });
});

describe("sse stream", () => {
  it("sends heartbeats and closes after the idle timeout", async () => {
    let now = 0;
    let closed = 0;
    const stream = openSseStream({
      headers: {},
      onClose: () => (closed += 1),
      now: () => now,
      heartbeatMs: 5,
      idleTimeoutMs: 1000,
    });
    const reader = stream.response.body!.getReader();
    const text = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await text()).toBe("retry: 2000\n\n");
    expect(await text()).toBe(": heartbeat\n\n");
    now = 1000;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stream.closed).toBe(true);
    expect(closed).toBe(1);
    stream.close();
    expect(closed).toBe(1);
  });
});

describe("slow pages", () => {
  it("disconnects a page that leaves too much unread", async () => {
    let closed = 0;
    const stream = openSseStream({ headers: {}, onClose: () => (closed += 1), maxQueuedBytes: 1024, heartbeatMs: 60_000 });
    for (let i = 0; i < 100 && !stream.closed; i += 1) stream.send(`data: ${"x".repeat(100)}\n\n`);
    expect(stream.closed).toBe(true);
    expect(closed).toBe(1);
    // The body errors, dropping what was queued, rather than waiting for the
    // page to drain it.
    await expect(stream.response.body!.getReader().read()).rejects.toThrow(/slow client/);
  });
});

describe("replay budget", () => {
  it("keeps the newest events within the byte budget", () => {
    const events = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, data: `"${"z".repeat(60_000)}"`, done: false }));
    const kept = trimReplay(events);
    expect(kept.at(-1)!.id).toBe(300);
    expect(kept.length).toBeLessThan(300);
    expect(kept.reduce((sum, event) => sum + ("data" in event ? event.data.length : 0), 0)).toBeLessThanOrEqual(REPLAY_MAX_BYTES);
  });

  /** Bytes of the events expression a frozen client holds, beyond the fixed `JSON.parse("")` around it. */
  const frozenBytes = (kept: Parameters<typeof frozenJson>[0]) => Buffer.byteLength(frozenValueSource(frozenJson(kept))) - 'JSON.parse("")'.length;

  it("measures frozen events as the client writes them", () => {
    // `"` grows the most: \u0022 in the JSON, then \u005cu0022 in the string literal.
    for (const char of ["<", '"', "\\", "a"]) {
      const events = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, data: char.repeat(30_000) }));
      const kept = trimFrozen(events);
      expect(kept.at(-1)!.id).toBe(300);
      expect(kept.length, char).toBeLessThan(300);
      expect(frozenBytes(kept), char).toBeLessThanOrEqual(FROZEN_MAX_BYTES);
      // Trimming keeps as many as fit: one more would not.
      if (kept.length < events.length) expect(frozenBytes([events[events.length - kept.length - 1]!, ...kept]), char).toBeGreaterThan(FROZEN_MAX_BYTES);
    }
  });

  it("keeps a frozen page under inline-vis's 5 MiB limit", () => {
    const events = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, data: "€".repeat(30_000) }));
    const kept = trimFrozen(events);
    expect(kept.at(-1)!.id).toBe(100);
    expect(frozenBytes(kept)).toBeLessThanOrEqual(FROZEN_MAX_BYTES);
  });

  it("counts UTF-8 bytes, not characters", () => {
    // Each "€" is three bytes, so 300 of these events hold about 54 MB.
    const events = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, data: `"${"€".repeat(60_000)}"`, done: false }));
    const kept = trimReplay(events);
    const bytes = kept.reduce((sum, event) => sum + ("data" in event ? Buffer.byteLength(event.data) : 0), 0);
    expect(bytes).toBeLessThanOrEqual(REPLAY_MAX_BYTES);
  });
});

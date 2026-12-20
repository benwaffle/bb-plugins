import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_LINE_BYTES, openFeed, readFeed, START_OF_FEED } from "./feed.js";

let root: string;
let directory: string;
let feed: string;
const big = { maxEvents: 1_000_000, maxBytes: 1 << 30 };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "live-feed-"));
  directory = join(root, "live");
  feed = join(directory, "run.jsonl");
  await mkdir(directory);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function readAll(cursor = START_OF_FEED, options = big) {
  const handle = await openFeed(directory, feed);
  if (handle === null) throw new Error("missing feed");
  try {
    return await readFeed(handle, cursor, options);
  } finally {
    await handle.close();
  }
}

describe("readFeed", () => {
  it("numbers complete lines and leaves a half-written line for later", async () => {
    await writeFile(feed, '{"a":1}\n{"b":2}\n{"c":');
    const first = await readAll();
    expect(first.events).toEqual([
      { id: 1, data: '{"a":1}', done: false },
      { id: 2, data: '{"b":2}', done: false },
    ]);
    await appendFile(feed, '3}\n{"done":true,"seconds":2}\n');
    const second = await readAll(first.cursor);
    expect(second.events).toEqual([
      { id: 3, data: '{"c":3}', done: false },
      { id: 4, data: '{"done":true,"seconds":2}', done: true },
    ]);
  });

  it("counts escaped bytes against the budget, not raw line length", async () => {
    // Each line is about 2 KiB of escaped quotes; as an event inside a signal
    // it encodes to about 4 KiB. Counting raw length would let 4 through.
    await writeFile(feed, Array.from({ length: 10 }, () => JSON.stringify('"'.repeat(1000))).join("\n") + "\n");
    const read = await readAll(START_OF_FEED, { maxEvents: 100, maxBytes: 6 * 1024 });
    expect(read.events.length).toBe(2);
  });

  it("keeps ids for lines it cannot deliver", async () => {
    await writeFile(feed, `not json\n"${"x".repeat(MAX_LINE_BYTES)}"\n{"ok":true}\n`);
    const read = await readAll();
    expect(read.events).toEqual([
      { id: 1, skipped: "invalid-json" },
      { id: 2, skipped: "too-long" },
      { id: 3, data: '{"ok":true}', done: false },
    ]);
  });

  it("skips a line longer than a read chunk once it is finished", async () => {
    await writeFile(feed, `"${"y".repeat(3 * 1024 * 1024)}`);
    expect((await readAll()).events).toEqual([]);
    await appendFile(feed, '"\n{"after":1}\n');
    expect((await readAll()).events).toEqual([
      { id: 1, skipped: "too-long" },
      { id: 2, data: '{"after":1}', done: false },
    ]);
  });

  it("reports a reset when the file shrinks under the cursor", async () => {
    await writeFile(feed, '{"a":1}\n{"b":2}\n');
    const first = await readAll();
    await truncate(feed, 0);
    await writeFile(feed, '{"new":1}\n');
    const second = await readAll(first.cursor);
    expect(second.reset).toBe(true);
    expect(second.cursor).toEqual(START_OF_FEED);
    expect((await readAll(second.cursor)).events).toEqual([{ id: 1, data: '{"new":1}', done: false }]);
  });

  it("honours skipThrough, maxEvents and maxBytes", async () => {
    await writeFile(feed, Array.from({ length: 10 }, (_, i) => JSON.stringify({ i })).join("\n") + "\n");
    const skipped = await readAll(START_OF_FEED, { ...big, skipThrough: 7 } as typeof big);
    expect(skipped.events.map((e) => e.id)).toEqual([8, 9, 10]);
    const limited = await readAll(START_OF_FEED, { maxEvents: 3, maxBytes: 1 << 30 });
    expect(limited.events.map((e) => e.id)).toEqual([1, 2, 3]);
    expect(limited.more).toBe(true);
    // The budget counts each event as encoded JSON, about 40 bytes here.
    const bytes = await readAll(START_OF_FEED, { maxEvents: 100, maxBytes: 60 });
    expect(bytes.events.map((e) => e.id)).toEqual([1, 2]);
  });
});

describe("openFeed", () => {
  it("returns null for a missing feed", async () => {
    expect(await openFeed(directory, feed)).toBeNull();
  });

  it("refuses a symlinked feed", async () => {
    await writeFile(join(root, "secret"), '{"secret":1}\n');
    await symlink(join(root, "secret"), feed);
    await expect(openFeed(directory, feed)).rejects.toThrow(/symlink/);
  });

  it("refuses a named pipe without blocking on it", async () => {
    await promisify(execFile)("mkfifo", [feed]);
    await expect(openFeed(directory, feed)).rejects.toThrow(/regular file/);
  }, 5000);

  it("refuses a symlinked live directory", async () => {
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "run.jsonl"), "{}\n");
    const linked = join(root, "linked");
    await symlink(elsewhere, linked);
    await expect(openFeed(linked, join(linked, "run.jsonl"))).rejects.toThrow(/plain directory/);
  });
});

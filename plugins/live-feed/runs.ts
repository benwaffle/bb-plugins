import { randomUUID } from "node:crypto";
import { frozenClientSource, frozenJson, liveClientSource, type FrozenEvent } from "./client.js";
import { START_OF_FEED, type FeedCursor, type FeedEvent } from "./feed.js";
import { hashKey, keyMatches, mintKey } from "./keys.js";
import { printable } from "./names.js";
import { controlFrame, eventFrame, openSseStream, type SseStream } from "./sse.js";
import type { InlinedPages, PageNote } from "./pages.js";

/** Events a newly connected page can replay; older events are summarized. */
export const REPLAY_MAX_EVENTS = 10_000;
/** Concurrent pages per run, and across every run on this server. */
export const MAX_STREAMS_PER_RUN = 8;
export const MAX_STREAMS_TOTAL = 64;
/** How long a finished run stays live before its key is revoked. */
export const DONE_GRACE_MS = 10 * 60_000;
/** The longest a key stays valid, finished or not. */
export const MAX_KEY_AGE_MS = 24 * 60 * 60_000;
/** How long a revoked run's record is kept before it is deleted. */
export const REVOKED_RECORD_TTL_MS = 3 * 24 * 60 * 60_000;
/** Replay bytes kept per run, below the per-page queue limit in sse.ts. */
export const REPLAY_MAX_BYTES = 8 * 1024 * 1024;
/** The most event JSON a frozen client carries, so a page that inlines it stays under inline-vis's 5 MiB limit. */
export const FROZEN_MAX_BYTES = 4 * 1024 * 1024;
/** The most events one host read may return (the host contract's limit). */
const HOST_READ_MAX_EVENTS = 10_000;
const READ_BATCH = 5_000;

/** What the plugin stores per run. The key itself is never stored. */
export interface RunRecord {
  thread: string;
  run: string;
  hostId: string;
  storageRoot: string;
  keyHash: string | null;
  createdAt: number;
  doneAt: number | null;
  revokedAt: number | null;
}

export interface FeedRead {
  exists: boolean;
  events: FeedEvent[];
  cursor: FeedCursor;
  reset: boolean;
  more: boolean;
  capped: boolean;
}

/** The host operations a run needs, bound to the host that owns its storage. */
export interface HostOps {
  init(
    record: RunRecord,
    args: { reset: boolean; client: string },
  ): Promise<{ created: boolean; lines: number } & InlinedPages>;
  append(record: RunRecord, lines: string[]): Promise<void>;
  writeClient(record: RunRecord, client: string): Promise<InlinedPages>;
  inlinePages(record: RunRecord): Promise<{ client: boolean } & InlinedPages>;
  read(record: RunRecord, args: { cursor: FeedCursor; skipThrough: number; maxEvents: number }): Promise<FeedRead>;
  watch(record: RunRecord, args: { watchId: string; cursor: FeedCursor }): Promise<void>;
  unwatch(record: RunRecord, watchId: string): Promise<void>;
}

export interface RunStore {
  get(thread: string, run: string): Promise<RunRecord | undefined>;
  put(record: RunRecord): Promise<void>;
  delete(thread: string, run: string): Promise<void>;
  list(thread?: string): Promise<RunRecord[]>;
}

export interface LiveFeedsOptions {
  host: HostOps;
  store: RunStore;
  /** Route path of the stream, e.g. `/api/v1/plugins/live-feed/http/stream`. */
  streamPath: string;
  log: { info(message: string): void; warn(message: string): void };
  now?: () => number;
}

interface Client {
  stream: SseStream;
  /** Set once the page has its replay; live lines go only to replayed pages. */
  replayed: boolean;
}

/** A run that at least one page is connected to: one host watch, many pages. */
interface ActiveFeed {
  key: string;
  record: RunRecord;
  watchId: string;
  clients: Set<Client>;
  /** The most recent events, oldest first, bounded by REPLAY_MAX_EVENTS. */
  recent: FeedEvent[];
  lastId: number;
  cursor: FeedCursor;
  ready: Promise<void>;
  /** Serializes signal handling so batches apply in order. */
  applying: Promise<void>;
  stopped: boolean;
}

export type StreamRequest = { thread: string | null; run: string | null; key: string | null; after: number };

export const STREAM_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  // no-transform and an explicit identity encoding keep compression
  // middleware from buffering the stream.
  "Cache-Control": "no-store, no-transform",
  "Content-Encoding": "identity",
  "X-Accel-Buffering": "no",
  "Access-Control-Allow-Origin": "*",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const feedKey = (thread: string, run: string) => `${thread}\u0000${run}`;

export class LiveFeeds {
  private readonly feeds = new Map<string, ActiveFeed>();
  private readonly byWatch = new Map<string, ActiveFeed>();
  private readonly revokeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private streams = 0;
  private disposed = false;
  private readonly now: () => number;

  constructor(private readonly options: LiveFeedsOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  get openStreams(): number {
    return this.streams;
  }

  clientsFor(thread: string, run: string): number {
    return this.feeds.get(feedKey(thread, run))?.clients.size ?? 0;
  }

  /** Create a run, or with `reset` empty it and issue a new key. */
  async init(args: { thread: string; run: string; hostId: string; storageRoot: string; reset: boolean }) {
    const existing = await this.options.store.get(args.thread, args.run);
    const key = mintKey();
    const record: RunRecord = {
      thread: args.thread,
      run: args.run,
      hostId: args.hostId,
      storageRoot: args.storageRoot,
      keyHash: hashKey(key),
      createdAt: this.now(),
      doneAt: args.reset ? null : (existing?.doneAt ?? null),
      revokedAt: null,
    };
    const client = liveClientSource({
      streamPath: this.options.streamPath,
      thread: args.thread,
      run: args.run,
      key,
    });
    // The record that accepts the new key is stored before any file carries
    // it, so a page never holds a key the server would refuse. A new key also
    // invalidates every page still connected with the old one.
    await this.options.store.put(record);
    this.closeFeed(args.thread, args.run, "revoked");
    this.clearRevokeTimer(args.thread, args.run);
    const result = await this.options.host.init(record, { reset: args.reset, client });
    return { record, created: result.created, lines: result.lines, pages: result.pages, notes: result.notes, previous: existing ?? null };
  }

  /** Inline the run's client, live or frozen, into the pages in live/ that include it. */
  async inlinePages(thread: string, run: string): Promise<InlinedPages> {
    const record = await this.requireRecord(thread, run);
    const result = await this.options.host.inlinePages(record);
    if (!result.client) throw new Error(`run "${run}" has no client file; start it again with bb live init ${run}`);
    return { pages: result.pages, notes: result.notes };
  }

  async append(thread: string, run: string, lines: string[]): Promise<RunRecord> {
    const record = await this.requireRecord(thread, run);
    if (record.revokedAt !== null) throw new Error(`run "${run}" has ended; start it again with bb live init ${run} --reset`);
    await this.options.host.append(record, lines);
    return record;
  }

  async list(thread: string): Promise<RunRecord[]> {
    return await this.options.store.list(thread);
  }

  async get(thread: string, run: string): Promise<RunRecord | undefined> {
    return await this.options.store.get(thread, run);
  }

  /**
   * Revoke a run's key, replace its client with a frozen copy of its events,
   * and close every page connected to it.
   */
  async revoke(thread: string, run: string, reason: string): Promise<{ notes: PageNote[] } | null> {
    const record = await this.options.store.get(thread, run);
    this.clearRevokeTimer(thread, run);
    if (record === undefined || record.revokedAt !== null) {
      this.closeFeed(thread, run, "revoked");
      return null;
    }
    const revoked: RunRecord = { ...record, keyHash: null, revokedAt: this.now() };
    await this.options.store.put(revoked);
    this.closeFeed(thread, run, "revoked");
    try {
      const { events } = await this.readAll(record);
      const frozen = trimFrozen(events.map(toFrozen));
      const { notes } = await this.options.host.writeClient(record, frozenClientSource(run, frozen, frozen[0]?.id ?? 0));
      for (const { page, note } of notes) this.options.log.warn(`live-feed: froze run ${run} (${reason}), but ${printable(page)}: ${printable(note)}`);
      return { notes };
    } catch (error) {
      this.options.log.warn(`live-feed: could not freeze run ${run} (${reason}): ${message(error)}`);
      return { notes: [] };
    }
  }

  async revokeThread(thread: string, reason: string): Promise<void> {
    for (const record of await this.options.store.list(thread)) {
      await this.revoke(record.thread, record.run, reason);
    }
  }

  /** Revoke runs whose grace period or key age has passed; restart grace timers for the rest. */
  async sweep(): Promise<void> {
    const now = this.now();
    for (const record of await this.options.store.list()) {
      if (record.revokedAt !== null) {
        if (now - record.revokedAt >= REVOKED_RECORD_TTL_MS) await this.options.store.delete(record.thread, record.run);
        continue;
      }
      const expired = now - record.createdAt >= MAX_KEY_AGE_MS;
      const graceOver = record.doneAt !== null && now - record.doneAt >= DONE_GRACE_MS;
      if (expired || graceOver) {
        await this.revoke(record.thread, record.run, expired ? "key age" : "finished");
      } else if (record.doneAt !== null) {
        this.scheduleRevoke(record, record.doneAt + DONE_GRACE_MS - now);
      }
    }
  }

  /** Re-establish watches after the host worker for `hostId` restarted. */
  async rewatchHost(hostId: string): Promise<void> {
    for (const feed of this.feeds.values()) {
      if (feed.record.hostId !== hostId || feed.stopped) continue;
      this.byWatch.delete(feed.watchId);
      feed.watchId = randomUUID();
      this.byWatch.set(feed.watchId, feed);
      try {
        await this.options.host.watch(feed.record, { watchId: feed.watchId, cursor: feed.cursor });
      } catch (error) {
        this.options.log.warn(`live-feed: could not resume watching run ${feed.record.run}: ${message(error)}`);
        this.closeFeed(feed.record.thread, feed.record.run, null);
      }
    }
  }

  /** Apply one batch pushed by a host watch. */
  onSignal(payload: { watchId: string; events: FeedEvent[]; cursor: FeedCursor; reset: boolean }): void {
    const feed = this.byWatch.get(payload.watchId);
    if (feed === undefined) return;
    feed.applying = feed.applying
      .then(() => this.applyBatch(feed, payload))
      .catch((error: unknown) => {
        this.options.log.warn(`live-feed: dropped a batch for run ${feed.record.run}: ${message(error)}`);
      });
  }

  onWatchError(watchId: string, error: string): void {
    const feed = this.byWatch.get(watchId);
    if (feed === undefined) return;
    this.options.log.warn(`live-feed: watch failed for run ${feed.record.run}: ${error}`);
    this.closeFeed(feed.record.thread, feed.record.run, null);
  }

  /**
   * Answer a stream request. Every refusal is the same 404 so a caller
   * without the key learns nothing about which runs exist, and no response
   * or log line repeats the key.
   */
  async openStream(request: StreamRequest): Promise<Response> {
    const notFound = () =>
      new Response("not found\n", {
        status: 404,
        headers: { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
      });
    if (this.disposed || request.thread === null || request.run === null || request.key === null) return notFound();
    const record = await this.options.store.get(request.thread, request.run);
    if (record === undefined || record.keyHash === null || !keyMatches(request.key, record.keyHash)) {
      return notFound();
    }
    if (this.now() - record.createdAt >= MAX_KEY_AGE_MS) {
      void this.revoke(record.thread, record.run, "key age");
      return notFound();
    }
    const key = feedKey(record.thread, record.run);
    const existing = this.feeds.get(key);
    if (this.streams >= MAX_STREAMS_TOTAL || (existing?.clients.size ?? 0) >= MAX_STREAMS_PER_RUN) {
      return new Response("too many live pages open\n", {
        status: 429,
        headers: { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*", "Retry-After": "10" },
      });
    }

    const feed = existing ?? this.startFeed(record);
    const client: Client = {
      stream: openSseStream({
        headers: STREAM_HEADERS,
        onClose: () => {
          this.streams -= 1;
          feed.clients.delete(client);
          if (feed.clients.size === 0) this.closeFeed(record.thread, record.run, null);
        },
      }),
      replayed: false,
    };
    this.streams += 1;
    feed.clients.add(client);

    feed.ready
      .then(async () => {
        // A page that has seen more lines than this server may be ahead of
        // the watch rather than looking at an emptied file. Read the file
        // up to its end before deciding.
        if (request.after > feed.lastId) await this.catchUp(feed);
      })
      .then(
        () => {
          if (client.stream.closed) return;
          this.replayTo(client, feed, request.after);
        },
        () => client.stream.close(),
      );
    return client.stream.response;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const timer of this.revokeTimers.values()) clearTimeout(timer);
    this.revokeTimers.clear();
    for (const feed of [...this.feeds.values()]) this.closeFeed(feed.record.thread, feed.record.run, null);
  }

  private startFeed(record: RunRecord): ActiveFeed {
    const feed: ActiveFeed = {
      key: feedKey(record.thread, record.run),
      record,
      watchId: randomUUID(),
      clients: new Set(),
      recent: [],
      lastId: 0,
      cursor: START_OF_FEED,
      ready: Promise.resolve(),
      applying: Promise.resolve(),
      stopped: false,
    };
    this.feeds.set(feed.key, feed);
    this.byWatch.set(feed.watchId, feed);
    feed.ready = (async () => {
      const { events, cursor } = await this.readAll(record);
      feed.recent = events;
      feed.lastId = cursor.line;
      feed.cursor = cursor;
      if (events.some((event) => "done" in event && event.done)) await this.markDone(feed);
      if (feed.stopped) return;
      // Signals that arrive before the watch call returns are applied after
      // the initial read: the host starts from feed.cursor.
      feed.applying = feed.applying.then(() => this.options.host.watch(record, { watchId: feed.watchId, cursor }));
      await feed.applying;
    })();
    feed.ready.catch((error: unknown) => {
      this.options.log.warn(`live-feed: could not open run ${record.run}: ${message(error)}`);
      this.closeFeed(record.thread, record.run, null);
    });
    return feed;
  }

  /** Read a whole feed in batches, keeping the last REPLAY_MAX_EVENTS events. */
  private async readAll(record: RunRecord): Promise<{ events: FeedEvent[]; cursor: FeedCursor; truncatedBefore: number }> {
    let cursor = START_OF_FEED;
    let events: FeedEvent[] = [];
    for (;;) {
      const read = await this.options.host.read(record, { cursor, skipThrough: 0, maxEvents: READ_BATCH });
      if (!read.exists) break;
      events = trimReplay(events.concat(read.events));
      const advanced = read.cursor.offset !== cursor.offset;
      cursor = read.cursor;
      if (!read.more || !advanced || read.capped) break;
    }
    return { events, cursor, truncatedBefore: events[0]?.id ?? 0 };
  }

  private replayTo(client: Client, feed: ActiveFeed, after: number): void {
    const first = feed.recent[0]?.id;
    if (first !== undefined && after < first - 1) {
      client.stream.send(controlFrame("truncated", { before: first }));
    }
    let done = false;
    for (const event of feed.recent) {
      if (event.id <= after) continue;
      client.stream.send(eventFrame(event));
      if ("done" in event && event.done) done = true;
    }
    if (after > feed.lastId) {
      // The page has seen more lines than the file holds: it was emptied.
      client.stream.send(controlFrame("reset"));
      for (const event of feed.recent) client.stream.send(eventFrame(event));
    }
    client.stream.send(controlFrame("caught-up"));
    client.replayed = true;
    if (done) client.stream.close();
  }

  private async applyBatch(
    feed: ActiveFeed,
    payload: { events: FeedEvent[]; cursor: FeedCursor; reset: boolean },
  ): Promise<void> {
    if (feed.stopped) return;
    if (payload.reset) {
      feed.recent = [];
      feed.lastId = 0;
      feed.cursor = START_OF_FEED;
      this.broadcast(feed, controlFrame("reset"));
    }
    let events = payload.events.filter((event) => event.id > feed.lastId);
    if (events.length === 0) return;
    if (events[0]!.id !== feed.lastId + 1) {
      // A batch went missing between host and server. Read the gap straight
      // from the file so every page still sees every line in order.
      events = (await this.readGap(feed, events[0]!.id - 1)).concat(events).filter((event) => event.id > feed.lastId);
    }
    let sawDone = false;
    for (const event of events) {
      feed.recent.push(event);
      feed.lastId = event.id;
      this.broadcast(feed, eventFrame(event));
      if ("done" in event && event.done) sawDone = true;
    }
    feed.cursor = payload.cursor;
    feed.recent = trimReplay(feed.recent);
    if (sawDone) {
      await this.markDone(feed);
      // Pages still waiting for their replay get the done line in it and close then.
      for (const client of [...feed.clients]) if (client.replayed) client.stream.close();
    }
  }

  /**
   * Apply every complete line after feed.cursor, read straight from the
   * file, in the same queue as watch batches so lines stay in order.
   */
  private catchUp(feed: ActiveFeed): Promise<void> {
    feed.applying = feed.applying.then(async () => {
      for (;;) {
        if (feed.stopped) return;
        const read = await this.options.host.read(feed.record, {
          cursor: feed.cursor,
          skipThrough: 0,
          maxEvents: HOST_READ_MAX_EVENTS,
        });
        if (!read.exists) return;
        const advanced = read.cursor.offset !== feed.cursor.offset;
        await this.applyBatch(feed, read);
        feed.cursor = read.cursor;
        if (!read.more || !advanced || read.reset) return;
      }
    }).catch((error: unknown) => {
      this.options.log.warn(`live-feed: could not catch up run ${feed.record.run}: ${message(error)}`);
    });
    return feed.applying;
  }

  /** Read lines after feed.lastId up to and including `through`, in host-sized batches. */
  private async readGap(feed: ActiveFeed, through: number): Promise<FeedEvent[]> {
    const events: FeedEvent[] = [];
    let cursor = feed.cursor;
    let last = feed.lastId;
    while (last < through) {
      const read = await this.options.host.read(feed.record, {
        cursor,
        skipThrough: last,
        maxEvents: Math.min(HOST_READ_MAX_EVENTS, through - last),
      });
      const fresh = read.events.filter((event) => event.id > last && event.id <= through);
      if (fresh.length === 0 || read.reset) break;
      events.push(...fresh);
      last = fresh.at(-1)!.id;
      cursor = read.cursor;
    }
    return events;
  }

  private async markDone(feed: ActiveFeed): Promise<void> {
    const record = await this.options.store.get(feed.record.thread, feed.record.run);
    if (record === undefined || record.doneAt !== null || record.revokedAt !== null) return;
    const done = { ...record, doneAt: this.now() };
    await this.options.store.put(done);
    this.scheduleRevoke(done, DONE_GRACE_MS);
  }

  private scheduleRevoke(record: RunRecord, delayMs: number): void {
    this.clearRevokeTimer(record.thread, record.run);
    const timer = setTimeout(() => {
      this.revokeTimers.delete(feedKey(record.thread, record.run));
      void this.revoke(record.thread, record.run, "finished");
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.revokeTimers.set(feedKey(record.thread, record.run), timer);
  }

  private clearRevokeTimer(thread: string, run: string): void {
    const key = feedKey(thread, run);
    const timer = this.revokeTimers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    this.revokeTimers.delete(key);
  }

  /** Send to every page that has its replay; feed.recent already holds this for the rest. */
  private broadcast(feed: ActiveFeed, text: string): void {
    for (const client of feed.clients) if (client.replayed) client.stream.send(text);
  }

  /** Stop a run's watch and close its pages, telling them why when `notice` is set. */
  private closeFeed(thread: string, run: string, notice: "revoked" | null): void {
    const feed = this.feeds.get(feedKey(thread, run));
    if (feed === undefined || feed.stopped) return;
    feed.stopped = true;
    this.feeds.delete(feed.key);
    this.byWatch.delete(feed.watchId);
    for (const client of [...feed.clients]) {
      if (notice !== null) client.stream.send(controlFrame(notice));
      client.stream.close();
    }
    void feed.ready
      .catch(() => {})
      .then(() => this.options.host.unwatch(feed.record, feed.watchId))
      .catch((error: unknown) => {
        this.options.log.warn(`live-feed: could not stop watching run ${run}: ${message(error)}`);
      });
  }

  private async requireRecord(thread: string, run: string): Promise<RunRecord> {
    const record = await this.options.store.get(thread, run);
    if (record === undefined) throw new Error(`no run "${run}" in this thread; start it with bb live init ${run}`);
    return record;
  }
}

/** Keep the newest events within REPLAY_MAX_EVENTS and REPLAY_MAX_BYTES. */
export function trimReplay(events: FeedEvent[]): FeedEvent[] {
  let bytes = 0;
  let start = events.length;
  while (start > 0 && events.length - start < REPLAY_MAX_EVENTS) {
    const event = events[start - 1]!;
    const size = "data" in event ? Buffer.byteLength(event.data) + 32 : 48;
    if (bytes + size > REPLAY_MAX_BYTES) break;
    bytes += size;
    start -= 1;
  }
  return start === 0 ? events : events.slice(start);
}

/** Keep the newest frozen events whose JSON, as frozenClientSource escapes it, fits in FROZEN_MAX_BYTES. */
export function trimFrozen(events: FrozenEvent[]): FrozenEvent[] {
  // The array's `[` and `]`; each event below adds its own comma or one of these.
  let bytes = 1;
  let start = events.length;
  while (start > 0) {
    // frozenValueSource writes each of these JSON characters as one in the string literal, `\` and `"` as six.
    const json = frozenJson(events[start - 1]);
    const size = json.length + 5 * (json.match(/[\\"]/g)?.length ?? 0) + 1;
    if (bytes + size > FROZEN_MAX_BYTES) break;
    bytes += size;
    start -= 1;
  }
  return start === 0 ? events : events.slice(start);
}

function toFrozen(event: FeedEvent): FrozenEvent {
  if ("skipped" in event) return { id: event.id, skipped: event.skipped };
  return { id: event.id, data: JSON.parse(event.data) as unknown, ...(event.done ? { done: true } : {}) };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

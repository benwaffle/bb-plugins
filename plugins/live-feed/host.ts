import { randomBytes } from "node:crypto";
import { constants, watch as watchFile, type FSWatcher } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  experimental_defineHostEntry,
  type ExperimentalHostRpcContext,
  type ExperimentalHostWatchSubscription,
} from "@get-bb/plugin-sdk/host";
import { hostContract, hostSignals, type HostSignals } from "./contract.js";
import { openFeed, readFeed, START_OF_FEED, type FeedCursor } from "./feed.js";
import { requireThreadStorageRoot, runPaths, type RunPaths } from "./names.js";
import { inlineIntoPages, readClient } from "./pages.js";

/** Most concurrent watches one host worker keeps, across every thread. */
export const MAX_HOST_WATCHES = 64;
/** Events and JSON bytes per signal, kept well under the host's limits. */
const SIGNAL_MAX_EVENTS = 2000;
const SIGNAL_MAX_BYTES = 512 * 1024;
/** Bytes per read call, bounded by the 8 MiB host RPC output limit. */
const READ_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Two watchers push changes: bb's native watcher on the live directory sees
 * the feed created, replaced or removed, and a watcher on the open feed file
 * sees each append. The second one matters on macOS, where the native
 * watcher reports appends to a file only once its writer closes it, so a
 * script that keeps the feed open would otherwise go unseen until it exits.
 * As a safety net, each open watch checks the feed's size this often; if the
 * file changed and neither watcher reported it, the feed is polled at
 * FALLBACK_POLL_MS until a watcher reports again.
 */
export const SAFETY_CHECK_MS = 30_000;
export const FALLBACK_POLL_MS = 1_000;

export interface HostEntryOptions {
  safetyCheckMs?: number;
  fallbackPollMs?: number;
  /** Whether to watch the feed file for appends; tests turn it off to exercise the other paths. */
  watchFeedFile?: boolean;
}

type Context = ExperimentalHostRpcContext<HostSignals>;

interface Watch {
  feed: string;
  handle: FileHandle | null;
  cursor: FeedCursor;
  subscription: ExperimentalHostWatchSubscription | null;
  /** Watches the file behind `handle` for appends. */
  fileWatcher: FSWatcher | null;
  watchFeedFile: boolean;
  /** Called by either watcher when the feed may have changed. */
  wake: () => void;
  /** The drain in progress, so change deliveries never read concurrently. */
  draining: Promise<void>;
  /** Whether a drain is queued behind the one in progress. */
  drainQueued: boolean;
  closed: boolean;
  /** The pending safety check or fallback poll. */
  timer: ReturnType<typeof setTimeout> | undefined;
}

const watches = new Map<string, Watch>();

/**
 * The directory that holds every thread's storage on this host, derived from
 * the worker's own data directory rather than from anything the server sends.
 * bb lays a daemon's data directory out as `<data dir>/plugins/<plugin id>/host-data`
 * for plugin host data and `<data dir>/thread-storage/<thread id>` for thread
 * storage.
 */
export function threadStorageBase(hostDataDir: string): string {
  const resolved = path.resolve(hostDataDir);
  if (path.basename(resolved) !== "host-data" || path.basename(path.dirname(path.dirname(resolved))) !== "plugins") {
    throw new Error("unexpected host data directory layout");
  }
  return path.join(path.dirname(path.dirname(path.dirname(resolved))), "thread-storage");
}

/**
 * Resolve a run's paths on this host, independently of the server. The root
 * must equal `<this host's thread storage>/<thread>`, be a real directory, and
 * resolve (following every symlink on the way) to a path inside the real
 * thread storage directory, before anything under it is opened.
 */
async function confine(
  target: { storageRoot: string; thread: string; run: string },
  context: Pick<Context, "experimental_paths">,
): Promise<RunPaths> {
  const root = requireThreadStorageRoot(target.storageRoot, target.thread);
  const base = threadStorageBase(context.experimental_paths.dataDir);
  if (root !== path.join(base, target.thread)) {
    throw new Error("path is not this thread's storage directory on this host");
  }
  await requirePlainDirectory(root, "thread storage directory");
  const [realBase, realRoot] = await Promise.all([realpath(base), realpath(root)]);
  if (realRoot !== path.join(realBase, target.thread)) {
    throw new Error("the thread storage directory resolves outside this host's thread storage");
  }
  return runPaths(root, target.run);
}

async function requirePlainDirectory(directory: string, what = "live directory"): Promise<void> {
  const stats = await lstat(directory);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`the ${what} is not a plain directory`);
  }
}

async function ensureLiveDirectory(directory: string): Promise<void> {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await requirePlainDirectory(directory);
}

/** Replace `file` by writing a sibling and renaming it over, so a page never loads half a file. */
async function writeAtomically(directory: string, file: string, content: string): Promise<void> {
  await requirePlainDirectory(directory);
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function countLines(directory: string, feed: string): Promise<number> {
  const handle = await openFeed(directory, feed);
  if (handle === null) return 0;
  try {
    let cursor = START_OF_FEED;
    for (;;) {
      const read = await readFeed(handle, cursor, {
        maxEvents: Number.MAX_SAFE_INTEGER,
        maxBytes: Number.MAX_SAFE_INTEGER,
        skipThrough: Number.MAX_SAFE_INTEGER,
      });
      if (read.cursor.offset === cursor.offset) return read.cursor.line;
      cursor = read.cursor;
    }
  } finally {
    await handle.close();
  }
}

async function closeWatch(watchId: string): Promise<boolean> {
  const watch = watches.get(watchId);
  if (watch === undefined) return false;
  watches.delete(watchId);
  watch.closed = true;
  if (watch.timer !== undefined) clearTimeout(watch.timer);
  await watch.draining.catch(() => {});
  await watch.subscription?.dispose().catch(() => {});
  watch.fileWatcher?.close();
  await watch.handle?.close().catch(() => {});
  return true;
}

/**
 * Watch the feed file that was just opened. fs.watch follows the file it
 * found at the path, so a replaced feed needs a new watcher; drain arms one
 * each time it opens the feed. If the platform cannot watch the file, the
 * directory watcher and the safety check still cover it.
 */
function armFileWatcher(watch: Watch): void {
  watch.fileWatcher?.close();
  watch.fileWatcher = null;
  if (!watch.watchFeedFile) return;
  try {
    const watcher = watchFile(watch.feed, { persistent: false }, () => watch.wake());
    watcher.on("error", () => {
      watcher.close();
      if (watch.fileWatcher === watcher) watch.fileWatcher = null;
    });
    watch.fileWatcher = watcher;
  } catch {
    watch.fileWatcher = null;
  }
}

/**
 * Read every complete line after the watch's cursor and push it to the
 * server in bounded batches. Runs after each change delivery and once when
 * the watch starts, which also covers lines written between the server's
 * last read and the watch starting.
 */
async function drain(watchId: string, watch: Watch, directory: string, context: Context) {
  if (watch.closed) return;
  if (watch.handle !== null && (await replaced(watch.handle, watch.feed))) {
    await watch.handle.close().catch(() => {});
    watch.handle = null;
    watch.fileWatcher?.close();
    watch.fileWatcher = null;
    watch.cursor = START_OF_FEED;
    await context.experimental_emitSignal("events", {
      watchId,
      events: [],
      cursor: START_OF_FEED,
      reset: true,
      capped: false,
    });
  }
  if (watch.handle === null) {
    watch.handle = await openFeed(directory, watch.feed);
    if (watch.handle === null) return;
    // Armed before reading, so an append after this point wakes another drain.
    armFileWatcher(watch);
  }
  for (;;) {
    if (watch.closed) return;
    const read = await readFeed(watch.handle, watch.cursor, {
      maxEvents: SIGNAL_MAX_EVENTS,
      maxBytes: SIGNAL_MAX_BYTES,
    });
    watch.cursor = read.cursor;
    if (read.events.length === 0 && !read.reset) return;
    await context.experimental_emitSignal("events", {
      watchId,
      events: read.events,
      cursor: read.cursor,
      reset: read.reset,
      capped: read.capped,
    });
    if (!read.more && !read.reset) return;
  }
}

/** Whether the feed path now names a different file than the open handle (it was replaced or removed). */
async function replaced(handle: FileHandle, feed: string): Promise<boolean> {
  const [open, current] = await Promise.all([
    handle.stat(),
    lstat(feed).catch(() => null),
  ]);
  return current === null || current.ino !== open.ino || current.dev !== open.dev;
}

/** Watch deliveries name paths absolute or relative to the watched directory. */
export function isFeedChange(changed: string, feed: string, run: string): boolean {
  return changed === feed || changed === `${run}.jsonl` || changed.endsWith(`/${run}.jsonl`);
}

export function createHostEntry(options: HostEntryOptions = {}) {
  const safetyCheckMs = options.safetyCheckMs ?? SAFETY_CHECK_MS;
  const fallbackPollMs = options.fallbackPollMs ?? FALLBACK_POLL_MS;
  const watchFeedFile = options.watchFeedFile ?? true;
  return experimental_defineHostEntry({
    contract: hostContract,
    experimental_signals: hostSignals,
    handlers: {
      async init({ storageRoot, thread, run, reset, client }, context) {
        const paths = await confine({ storageRoot, thread, run }, context);
        await ensureLiveDirectory(paths.directory);
        let created = false;
        const flags =
          constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK |
          (reset ? constants.O_TRUNC : 0);
        try {
          const existing = await lstat(paths.feed);
          if (!existing.isFile()) throw new Error("the feed is not a regular file");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          created = true;
        }
        const handle = await open(paths.feed, flags, 0o600);
        try {
          if (!(await handle.stat()).isFile()) throw new Error("the feed is not a regular file");
        } finally {
          await handle.close();
        }
        await writeAtomically(paths.directory, paths.client, client);
        const { pages } = await inlineIntoPages(paths.directory, run, client);
        return { created, lines: reset || created ? 0 : await countLines(paths.directory, paths.feed), pages };
      },

      async append({ storageRoot, thread, run, lines }, context) {
        const paths = await confine({ storageRoot, thread, run }, context);
        await requirePlainDirectory(paths.directory);
        // O_NONBLOCK: a named pipe at the feed path fails the open or the check
        // below rather than blocking it.
        const handle = await open(
          paths.feed,
          constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          if (!(await handle.stat()).isFile()) throw new Error("the feed is not a regular file");
          await handle.write(`${lines.join("\n")}\n`);
        } finally {
          await handle.close();
        }
        return { appended: lines.length };
      },

      async writeClient({ storageRoot, thread, run, client }, context) {
        const paths = await confine({ storageRoot, thread, run }, context);
        await writeAtomically(paths.directory, paths.client, client);
        const { pages } = await inlineIntoPages(paths.directory, run, client);
        return { written: true, pages };
      },

      async inlinePages({ storageRoot, thread, run }, context) {
        const paths = await confine({ storageRoot, thread, run }, context);
        await requirePlainDirectory(paths.directory);
        const client = await readClient(paths.client);
        if (client === null) return { client: false, pages: [], notes: [] };
        return { client: true, ...(await inlineIntoPages(paths.directory, run, client)) };
      },

      async read({ storageRoot, thread, run, cursor, skipThrough, maxEvents }, context) {
        const paths = await confine({ storageRoot, thread, run }, context);
        const handle = await openFeed(paths.directory, paths.feed);
        if (handle === null) {
          return { exists: false, events: [], cursor, reset: false, more: false, capped: false };
        }
        try {
          let next = cursor;
          for (;;) {
            const read = await readFeed(handle, next, { maxEvents, maxBytes: READ_MAX_BYTES, skipThrough });
            // Lines up to skipThrough are counted but not returned; keep
            // scanning until there is something to return or nothing left.
            if (read.events.length > 0 || read.reset || read.cursor.offset === next.offset || read.capped) {
              return { exists: true, ...read };
            }
            next = read.cursor;
          }
        } finally {
          await handle.close();
        }
      },

      async watch({ storageRoot, thread, run, watchId, cursor }, context) {
        if (watches.has(watchId)) return { watching: true };
        if (watches.size >= MAX_HOST_WATCHES) {
          throw new Error(`this host already has ${MAX_HOST_WATCHES} live feeds open`);
        }
        const paths = await confine({ storageRoot, thread, run }, context);
        await requirePlainDirectory(paths.directory);
        const watch: Watch = {
          feed: paths.feed,
          handle: null,
          cursor,
          subscription: null,
          fileWatcher: null,
          watchFeedFile,
          wake: () => {},
          draining: Promise.resolve(),
          drainQueued: false,
          closed: false,
          timer: undefined,
        };
        watches.set(watchId, watch);
        // Whether a watcher reported a feed change since the last check,
        // and the feed's size at that check.
        let reported = false;
        let checkedSize = -1;
        let polling = false;
        // A burst of changes queues at most one drain behind the running one;
        // that drain reads everything appended up to when it starts.
        const schedule = () => {
          if (watch.drainQueued) return;
          watch.drainQueued = true;
          watch.draining = watch.draining
            .then(() => {
              watch.drainQueued = false;
              return drain(watchId, watch, paths.directory, context);
            })
            .catch(async (error: unknown) => {
              if (watch.closed) return;
              await context
                .experimental_emitSignal("watchError", {
                  watchId,
                  message: error instanceof Error ? error.message : String(error),
                })
                .catch(() => {});
            });
        };
        watch.wake = () => {
          reported = true;
          schedule();
        };
        try {
          watch.subscription = await context.experimental_watch(
            { rootPath: paths.directory, debounceMs: 10, maxWaitMs: 50 },
            (event) => {
              if (event.kind === "watch-error") {
                void context
                  .experimental_emitSignal("watchError", { watchId, message: event.message })
                  .catch(() => {});
                return;
              }
              const touched =
                event.kind === "rescan-required" ||
                event.changes.some((change) => isFeedChange(change.path, paths.feed, run));
              if (touched) watch.wake();
            },
          );
        } catch (error) {
          await closeWatch(watchId);
          throw error;
        }
        const check = async () => {
          if (watch.closed) return;
          const size = await lstat(paths.feed).then((stats) => stats.size, () => -1);
          const changed = checkedSize !== -1 && size !== checkedSize;
          checkedSize = size;
          if (reported) {
            polling = false;
          } else if (changed) {
            polling = true;
            schedule();
          } else {
            polling = false;
          }
          reported = false;
          if (watch.closed) return;
          watch.timer = setTimeout(() => void check(), polling ? fallbackPollMs : safetyCheckMs);
          watch.timer.unref?.();
        };
        schedule();
        void check();
        return { watching: true };
      },

      async unwatch({ watchId }) {
        return { stopped: await closeWatch(watchId) };
      },
    },
    dispose: async () => {
      await Promise.all([...watches.keys()].map((watchId) => closeWatch(watchId)));
    },
  });
}

export default createHostEntry();

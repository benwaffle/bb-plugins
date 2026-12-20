import path from "node:path";

/** Run names: lowercase letters, digits and dashes, 1 to 64 characters. */
export const RUN_NAME_PATTERN = /^[a-z0-9-]{1,64}$/;

/** bb thread ids, e.g. `thr_5jv52jtzdn`. */
export const THREAD_ID_PATTERN = /^thr_[a-z0-9]{1,64}$/;

/** bb keeps each thread's storage at `<data dir>/thread-storage/<thread id>`. */
const THREAD_STORAGE_PARENT = "thread-storage";

/** The directory under a thread's storage root that holds every run. */
export const LIVE_DIRECTORY = "live";

export function isRunName(value: unknown): value is string {
  return typeof value === "string" && RUN_NAME_PATTERN.test(value);
}

export function requireRunName(value: unknown): string {
  if (!isRunName(value)) {
    throw new Error(
      `run names use only a-z, 0-9 and "-", 1 to 64 characters; got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * Check that `storageRoot` has the shape of the named thread's storage
 * directory, `<data dir>/thread-storage/<thread>`. The host applies this to
 * every path the server sends, so it never touches a directory that is not
 * some thread's storage, whatever the server asks for.
 */
export function requireThreadStorageRoot(storageRoot: string, thread: string): string {
  if (!THREAD_ID_PATTERN.test(thread)) throw new Error("not a bb thread id");
  if (!path.isAbsolute(storageRoot)) throw new Error("thread storage root must be an absolute path");
  const resolved = path.resolve(storageRoot);
  if (resolved !== storageRoot.replace(/\/+$/, "")) throw new Error("thread storage root must be a normalized path");
  if (path.basename(resolved) !== thread || path.basename(path.dirname(resolved)) !== THREAD_STORAGE_PARENT) {
    throw new Error("path is not this thread's storage directory");
  }
  return resolved;
}

export interface RunPaths {
  /** `<storage>/live` */
  directory: string;
  /** `<storage>/live/<run>.jsonl`, the feed scripts append to. */
  feed: string;
  /** `<storage>/live/<run>.live.js`, the client pages include. */
  client: string;
}

/**
 * Absolute paths for one run. The run name is validated, so the joined paths
 * cannot leave `<storage>/live`; the containment check below guards against a
 * future change to the name pattern.
 */
export function runPaths(storageRoot: string, run: string): RunPaths {
  requireRunName(run);
  if (!path.isAbsolute(storageRoot)) {
    throw new Error("thread storage root must be an absolute path");
  }
  const directory = path.join(path.resolve(storageRoot), LIVE_DIRECTORY);
  const feed = path.join(directory, `${run}.jsonl`);
  const client = path.join(directory, `${run}.live.js`);
  for (const file of [feed, client]) {
    if (path.dirname(file) !== directory) {
      throw new Error("run path escapes the live directory");
    }
  }
  return { directory, feed, client };
}

/**
 * Control characters, the line and paragraph separators, and the bidi
 * embedding, override and isolate controls: characters that can move the
 * cursor, recolor or reorder a terminal line.
 */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** `text` with each unprintable character replaced by `?`, for page names and notes shown in a terminal or log. */
export function printable(text: string): string {
  return text.replace(UNPRINTABLE, "?");
}

/** Storage-relative path of a run's files, for messages and directives. */
export function relativeRunFile(run: string, kind: "feed" | "client"): string {
  requireRunName(run);
  return `${LIVE_DIRECTORY}/${run}${kind === "feed" ? ".jsonl" : ".live.js"}`;
}

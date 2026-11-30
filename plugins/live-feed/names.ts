import path from "node:path";

/** Run names: lowercase letters, digits and dashes, 1 to 64 characters. */
export const RUN_NAME_PATTERN = /^[a-z0-9-]{1,64}$/;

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

/** Storage-relative path of a run's files, for messages and directives. */
export function relativeRunFile(run: string, kind: "feed" | "client"): string {
  requireRunName(run);
  return `${LIVE_DIRECTORY}/${run}${kind === "feed" ? ".jsonl" : ".live.js"}`;
}

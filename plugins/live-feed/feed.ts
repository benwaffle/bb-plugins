import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";

/** The longest line a feed may contain. Longer lines become a skipped event. */
export const MAX_LINE_BYTES = 64 * 1024;
/** The largest feed file read. Lines past this offset are not delivered. */
export const MAX_FEED_BYTES = 64 * 1024 * 1024;
/** The most bytes one read pulls from the file. */
const READ_CHUNK_BYTES = 1024 * 1024;

/**
 * One line of a feed. `id` is the 1-based line number, so an id names the
 * same event across reconnects, reloads and server restarts. `data` is the
 * line's JSON text, already validated. A line that is too long or not JSON
 * keeps its id and carries `skipped` instead.
 */
export type FeedEvent =
  | { id: number; data: string; done: boolean }
  | { id: number; skipped: "too-long" | "invalid-json" };

/** A position in a feed: the byte offset after the last complete line read. */
export interface FeedCursor {
  offset: number;
  line: number;
}

export const START_OF_FEED: FeedCursor = { offset: 0, line: 0 };

export interface FeedRead {
  events: FeedEvent[];
  cursor: FeedCursor;
  /** The file is shorter than the cursor: it was truncated or replaced. */
  reset: boolean;
  /** More complete lines remain after this read. */
  more: boolean;
  /** The cursor reached MAX_FEED_BYTES; nothing after it is read. */
  capped: boolean;
}

export function parseFeedLine(id: number, raw: Buffer): FeedEvent {
  if (raw.length > MAX_LINE_BYTES) return { id, skipped: "too-long" };
  const text = raw.toString("utf8").replace(/\r$/, "");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { id, skipped: "invalid-json" };
  }
  const done =
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).done === true;
  return { id, data: JSON.stringify(value), done };
}

/**
 * Open a feed for reading without following a symlink at the final path
 * component, after checking that the live directory itself is a real
 * directory and not a symlink. Returns null when the feed does not exist.
 */
export async function openFeed(
  directory: string,
  feed: string,
): Promise<FileHandle | null> {
  try {
    const stats = await lstat(directory);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error("the live directory is not a plain directory");
    }
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    // O_NONBLOCK keeps a named pipe at the feed path from blocking the open;
    // it has no effect on a regular file, and anything else is refused below.
    const handle = await open(feed, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile()) {
      await handle.close();
      throw new Error("the feed is not a regular file");
    }
    // The live directory could have been swapped for a symlink between the
    // lstat above and the open. Confirm it still resolves inside its parent
    // and that the opened file is the one at its real path.
    const [realDirectory, realParent] = await Promise.all([
      realpath(directory).catch(() => null),
      realpath(path.dirname(directory)).catch(() => null),
    ]);
    const plain = realDirectory !== null && realParent !== null && realDirectory === path.join(realParent, path.basename(directory));
    const atPath = plain ? await lstat(path.join(realDirectory, path.basename(feed))).catch(() => null) : null;
    if (atPath === null || atPath.dev !== stats.dev || atPath.ino !== stats.ino) {
      await handle.close();
      throw new Error("the live directory changed while the feed was opened");
    }
    return handle;
  } catch (error) {
    if (isMissing(error)) return null;
    if (isSymlinkRefusal(error)) {
      throw new Error("the feed is a symlink; live-feed reads only regular files");
    }
    throw error;
  }
}

/**
 * Read complete lines after `cursor`, up to `maxEvents` events and one read
 * chunk. A trailing line without its newline is left for the next read, so a
 * writer that is part-way through a line is never seen half-written.
 */
export async function readFeed(
  handle: FileHandle,
  cursor: FeedCursor,
  options: { maxEvents: number; maxBytes: number; skipThrough?: number },
): Promise<FeedRead> {
  const { size } = await handle.stat();
  if (size < cursor.offset) {
    return { events: [], cursor: START_OF_FEED, reset: true, more: size > 0, capped: false };
  }
  const limit = Math.min(size, MAX_FEED_BYTES);
  const events: FeedEvent[] = [];
  let { offset, line } = cursor;
  let bytes = 0;
  const skipThrough = options.skipThrough ?? 0;
  const full = () => events.length >= options.maxEvents || bytes >= options.maxBytes;

  while (offset < limit && !full()) {
    const length = Math.min(READ_CHUNK_BYTES, limit - offset);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    if (bytesRead === 0) break;
    const chunk = buffer.subarray(0, bytesRead);

    let start = 0;
    let consumed = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline === -1) break;
      line += 1;
      consumed = newline + 1;
      if (line > skipThrough) {
        const event = parseFeedLine(line, chunk.subarray(start, newline));
        events.push(event);
        // Count the event as it is sent (JSON inside a signal or RPC result),
        // where quotes and control characters in the data are escaped.
        bytes += Buffer.byteLength(JSON.stringify(event));
      }
      start = newline + 1;
      if (full()) break;
    }

    if (consumed === 0) {
      // No newline in this chunk. Once the pending line is already longer
      // than MAX_LINE_BYTES it can never be delivered, so skip to its end if
      // the writer has finished it, and otherwise wait for more bytes.
      if (bytesRead > MAX_LINE_BYTES) {
        const end = await findNewline(handle, offset + bytesRead, limit);
        if (end === -1) break;
        line += 1;
        if (line > skipThrough) events.push({ id: line, skipped: "too-long" });
        offset = end + 1;
        continue;
      }
      break;
    }
    offset += consumed;
  }

  return {
    events,
    cursor: { offset, line },
    reset: false,
    more: offset < limit && full(),
    capped: offset >= MAX_FEED_BYTES,
  };
}

async function findNewline(handle: FileHandle, from: number, limit: number): Promise<number> {
  const buffer = Buffer.alloc(READ_CHUNK_BYTES);
  for (let at = from; at < limit; ) {
    const length = Math.min(READ_CHUNK_BYTES, limit - at);
    const { bytesRead } = await handle.read(buffer, 0, length, at);
    if (bytesRead === 0) return -1;
    const index = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (index !== -1) return at + index;
    at += bytesRead;
  }
  return -1;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function isSymlinkRefusal(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ELOOP" || code === "EMLINK";
}

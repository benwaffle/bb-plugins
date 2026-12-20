import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";

/**
 * inline-vis renders a page from its HTML alone in an opaque-origin frame. A
 * `<script src="<run>.live.js">` there loads through bb's file route, which a
 * signed-in browser (bb's web app, bb connect, a phone) only serves with a
 * session cookie the frame never sends. Pages therefore carry the client
 * inline, in a block marked `data-bb-live="<run>"`, which is rewritten
 * whenever the run's client is.
 */

/** inline-vis refuses HTML files larger than this. */
export const MAX_PAGE_BYTES = 5 * 1024 * 1024;
/** The largest client this host reads back from disk to inline. */
const MAX_CLIENT_BYTES = 8 * 1024 * 1024;
/** Longer start tags are not inspected for a run's script. */
const MAX_TAG_CHARS = 4096;

const PAGE_EXTENSIONS = new Set([".html", ".htm"]);
/**
 * O_NONBLOCK keeps an open of a named pipe from waiting for a writer; it has
 * no effect on regular files, and anything that is not one is skipped.
 */
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Make script text safe to place between `<script>` and `</script>`. */
function scriptText(source: string): string {
  return source.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
}

/** Attribute values of one start tag's attribute text, keyed by lowercase name. */
function attributes(text: string): Map<string, string> {
  const found = new Map<string, string>();
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of text.matchAll(pattern)) {
    const name = match[1]!.toLowerCase();
    if (!found.has(name)) found.set(name, match[2] ?? match[3] ?? match[4] ?? "");
  }
  return found;
}

/** Index of the next `</script` (any case) at or after `from`, or -1. */
function closingScript(html: string, from: number): number {
  for (let at = html.indexOf("</", from); at !== -1; at = html.indexOf("</", at + 2)) {
    if (html.slice(at + 2, at + 8).toLowerCase() === "script") return at;
  }
  return -1;
}

/** Whether `html` mentions the run's client at all; pages that do not are never parsed. */
export function mentionsRun(html: string, run: string): boolean {
  return html.includes(`${run}.live.js`) || html.includes("data-bb-live");
}

/**
 * Replace each `<script src="<run>.live.js"></script>` and each existing
 * `data-bb-live="<run>"` block in `html` with an inline block holding
 * `client`. One linear pass: comments and the bodies of other scripts are
 * skipped whole, so text that only looks like a tag inside them is never
 * matched, and a start tag is inspected only up to MAX_TAG_CHARS.
 */
export function inlineClient(html: string, run: string, client: string): { html: string; blocks: number } {
  const block = `<script data-bb-live="${run}">\n${scriptText(client)}\n</script>`;
  const parts: string[] = [];
  let copied = 0;
  let blocks = 0;
  let at = html.indexOf("<");
  while (at !== -1) {
    if (html.startsWith("<!--", at)) {
      const end = html.indexOf("-->", at + 4);
      if (end === -1) break;
      at = html.indexOf("<", end + 3);
      continue;
    }
    const isScript =
      html.slice(at + 1, at + 7).toLowerCase() === "script" && /[\s>/]/.test(html.charAt(at + 7));
    if (!isScript) {
      at = html.indexOf("<", at + 1);
      continue;
    }
    const tagEnd = html.indexOf(">", at + 7);
    if (tagEnd === -1) break;
    const close = closingScript(html, tagEnd + 1);
    if (close === -1) break;
    const closeEnd = html.indexOf(">", close + 8);
    if (closeEnd === -1) break;
    if (tagEnd - at <= MAX_TAG_CHARS) {
      const attrs = attributes(html.slice(at + 7, tagEnd));
      const src = attrs.get("src");
      const ours =
        attrs.get("data-bb-live") === run ||
        ((src === `${run}.live.js` || src === `./${run}.live.js`) && html.slice(tagEnd + 1, close).trim() === "");
      if (ours) {
        parts.push(html.slice(copied, at), block);
        copied = closeEnd + 1;
        blocks += 1;
      }
    }
    at = html.indexOf("<", closeEnd + 1);
  }
  if (blocks === 0) return { html, blocks };
  parts.push(html.slice(copied));
  return { html: parts.join(""), blocks };
}

interface RegularFile {
  text: string;
  dev: number;
  ino: number;
}

async function readRegularFile(file: string, maxBytes: number): Promise<RegularFile | null> {
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "EMLINK") return null;
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maxBytes) return null;
    return { text: await handle.readFile("utf8"), dev: stats.dev, ino: stats.ino };
  } finally {
    await handle.close();
  }
}

/** Read the run's client back from disk, so the key never has to pass through the server. */
export async function readClient(clientFile: string): Promise<string | null> {
  return (await readRegularFile(clientFile, MAX_CLIENT_BYTES))?.text ?? null;
}

/** Whether `directory` still resolves to itself inside its parent, and `file` is still `read`. */
async function unchanged(directory: string, file: string, read: RegularFile): Promise<boolean> {
  const [realDirectory, realParent, current] = await Promise.all([
    realpath(directory).catch(() => null),
    realpath(path.dirname(directory)).catch(() => null),
    lstat(file).catch(() => null),
  ]);
  return (
    realDirectory !== null &&
    realParent !== null &&
    realDirectory === path.join(realParent, path.basename(directory)) &&
    current !== null &&
    current.isFile() &&
    current.dev === read.dev &&
    current.ino === read.ino
  );
}

async function rewritePage(directory: string, run: string, client: string, name: string): Promise<boolean> {
  const file = path.join(directory, name);
  const read = await readRegularFile(file, MAX_PAGE_BYTES);
  if (read === null || !mentionsRun(read.text, run)) return false;
  const result = inlineClient(read.text, run, client);
  if (result.blocks === 0 || result.html === read.text) return false;
  if (Buffer.byteLength(result.html) > MAX_PAGE_BYTES) return false;
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  // The rewritten page holds the run's key, so only its owner may read it.
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(result.html, "utf8");
  } finally {
    await handle.close();
  }
  try {
    // The directory or page could have been swapped while it was rewritten.
    if (!(await unchanged(directory, file, read))) {
      await rm(temporary, { force: true });
      return false;
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return true;
}

/**
 * Inline `client` into every page directly in `directory` that includes or
 * already carries the run's client. Symlinks, non-files, pages that cannot
 * be read and pages that would grow past MAX_PAGE_BYTES are left alone, each
 * on its own, so one bad page does not stop the rest. Returns the pages
 * rewritten.
 */
export async function inlineIntoPages(directory: string, run: string, client: string): Promise<string[]> {
  const rewritten: string[] = [];
  for (const name of (await readdir(directory)).sort()) {
    if (name.startsWith(".") || !PAGE_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
    try {
      if (await rewritePage(directory, run, client, name)) rewritten.push(name);
    } catch {
      // Skipped: unreadable, or changed underneath the rewrite.
    }
  }
  return rewritten;
}

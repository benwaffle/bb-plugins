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
/** The characters HTML treats as whitespace inside tags (not JS `\s`, which also matches VT, NBSP and U+FEFF). */
const HTML_SPACE = "\t\n\f\r ";

function isHtmlSpace(char: string): boolean {
  return char !== "" && HTML_SPACE.includes(char);
}

function scriptText(source: string): string {
  return source.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
}

/** Attribute values of one start tag's attribute text, keyed by lowercase name. */
function attributes(text: string): Map<string, string> {
  const found = new Map<string, string>();
  const pattern = /([^\t\n\f\r "'<>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'=<>`]+)))?/g;
  for (const match of text.matchAll(pattern)) {
    const name = match[1]!.toLowerCase();
    if (!found.has(name)) found.set(name, match[2] ?? match[3] ?? match[4] ?? "");
  }
  return found;
}

/**
 * Elements whose content HTML reads as text up to their own end tag, so
 * anything that looks like a tag inside them is not one.
 */
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"]);

/** Index of the next `</name` (any case) ending in HTML whitespace, `/` or `>` at or after `from`, or -1. */
function closingTag(html: string, name: string, from: number): number {
  for (let at = html.indexOf("</", from); at !== -1; at = html.indexOf("</", at + 2)) {
    if (html.slice(at + 2, at + 2 + name.length).toLowerCase() === name && isTagNameEnd(html.charAt(at + 2 + name.length))) {
      return at;
    }
  }
  return -1;
}

function isTagNameEnd(char: string): boolean {
  return char === "/" || char === ">" || isHtmlSpace(char);
}

/**
 * Index of the `>` that ends the start tag whose attributes begin at `from`,
 * or -1. A quoted attribute value is skipped whole, so a `>` or `<` inside
 * it does not end the tag.
 */
function startTagEnd(html: string, from: number): number {
  let afterEquals = false;
  for (let at = from; at < html.length; at += 1) {
    const char = html[at]!;
    if (char === ">") return at;
    if (char === "=") {
      afterEquals = true;
      continue;
    }
    if (afterEquals && (char === '"' || char === "'")) {
      const close = html.indexOf(char, at + 1);
      if (close === -1) return -1;
      at = close;
      afterEquals = false;
      continue;
    }
    if (!isHtmlSpace(char)) afterEquals = false;
  }
  return -1;
}

/** Index just past the comment starting at `at` (`<!--`), following HTML's rules for `<!-->`, `<!--->` and `--!>`, or -1. */
function commentEnd(html: string, at: number): number {
  if (html.startsWith(">", at + 4)) return at + 5;
  if (html.startsWith("->", at + 4)) return at + 6;
  for (let dashes = html.indexOf("--", at + 4); dashes !== -1; dashes = html.indexOf("--", dashes + 1)) {
    if (html.charAt(dashes + 2) === ">") return dashes + 3;
    if (html.startsWith("!>", dashes + 2)) return dashes + 4;
  }
  return -1;
}

/** Whether `html` mentions the run's client at all; pages that do not are never parsed. */
export function mentionsRun(html: string, run: string): boolean {
  return html.includes(`${run}.live.js`) || html.includes("data-bb-live");
}

export interface Inlined {
  html: string;
  blocks: number;
  /** Set when the result would pass `maxLength`; `html` is then the input unchanged. */
  tooLarge: boolean;
}

/**
 * Replace each top-level `<script src="<run>.live.js"></script>` and each
 * existing `data-bb-live="<run>"` block in `html` with an inline block
 * holding `client`. One linear pass that tokenizes the way HTML does for
 * what matters here: comments (including `<!-->` and `--!>`), `<!...>` and
 * `<?...>` declarations, end tags, quoted attribute values, and the content
 * of script, style, textarea, title and the other raw-text elements are all
 * skipped whole, and `<plaintext>` ends the scan. So text that only looks
 * like a marker is never replaced. A start tag's attributes are read only up
 * to MAX_TAG_CHARS. The pass stops as soon as the output would exceed
 * `maxLength` characters, without building it.
 */
export function inlineClient(html: string, run: string, client: string, maxLength = Number.POSITIVE_INFINITY): Inlined {
  const block = `<script data-bb-live="${run}">\n${scriptText(client)}\n</script>`;
  const parts: string[] = [];
  let copied = 0;
  let length = 0;
  let blocks = 0;
  let at = html.indexOf("<");
  while (at !== -1) {
    const next = html.charAt(at + 1);
    if (html.startsWith("<!--", at)) {
      const end = commentEnd(html, at);
      if (end === -1) break;
      at = html.indexOf("<", end);
      continue;
    }
    if (next === "!" || next === "?" || next === "/") {
      const end = html.indexOf(">", at + 2);
      if (end === -1) break;
      at = html.indexOf("<", end + 1);
      continue;
    }
    const name = /^[A-Za-z][^\t\n\f\r />]*/.exec(html.slice(at + 1, at + 33))?.[0]?.toLowerCase();
    if (name === undefined) {
      at = html.indexOf("<", at + 1);
      continue;
    }
    const tagEnd = startTagEnd(html, at + 1 + name.length);
    if (tagEnd === -1) break;
    if (name === "plaintext") break;
    if (!RAW_TEXT_ELEMENTS.has(name)) {
      at = html.indexOf("<", tagEnd + 1);
      continue;
    }
    const close = closingTag(html, name, tagEnd + 1);
    if (close === -1) break;
    const closeEnd = html.indexOf(">", close + 2 + name.length);
    if (closeEnd === -1) break;
    if (name === "script" && tagEnd - at <= MAX_TAG_CHARS) {
      const attrs = attributes(html.slice(at + 7, tagEnd));
      const src = attrs.get("src");
      const ours =
        attrs.get("data-bb-live") === run ||
        ((src === `${run}.live.js` || src === `./${run}.live.js`) && /^[\t\n\f\r ]*$/.test(html.slice(tagEnd + 1, close)));
      if (ours) {
        length += at - copied + block.length;
        if (length + (html.length - closeEnd - 1) > maxLength) return { html, blocks: 0, tooLarge: true };
        parts.push(html.slice(copied, at), block);
        copied = closeEnd + 1;
        blocks += 1;
      }
    }
    at = html.indexOf("<", closeEnd + 1);
  }
  if (blocks === 0) return { html, blocks, tooLarge: false };
  parts.push(html.slice(copied));
  return { html: parts.join(""), blocks, tooLarge: false };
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

/**
 * Read the run's client back from disk, so the key never has to pass through
 * the server. Null when there is no client file; throws when something other
 * than a regular file of at most MAX_CLIENT_BYTES is in its place.
 */
export async function readClient(clientFile: string): Promise<string | null> {
  const read = await readRegularFile(clientFile, MAX_CLIENT_BYTES);
  if (read !== null) return read.text;
  const stats = await lstat(clientFile).catch(() => null);
  if (stats === null) return null;
  throw new Error(
    stats.isFile() ? "the run's client file is too large to inline" : "the run's client is not a regular file",
  );
}

/** The real path of `directory`, when it resolves to itself inside its parent's real path; otherwise null. */
async function plainRealDirectory(directory: string): Promise<string | null> {
  const [realDirectory, realParent] = await Promise.all([
    realpath(directory).catch(() => null),
    realpath(path.dirname(directory)).catch(() => null),
  ]);
  if (realDirectory === null || realParent === null) return null;
  return realDirectory === path.join(realParent, path.basename(directory)) ? realDirectory : null;
}

/**
 * Whether `directory` still resolves to the same real path as when the pass
 * started (so no component of it was swapped) and `file` is still `read`.
 */
async function unchanged(directory: string, realDirectory: string, file: string, read: RegularFile): Promise<boolean> {
  const [now, current] = await Promise.all([plainRealDirectory(directory), lstat(file).catch(() => null)]);
  return (
    now === realDirectory &&
    current !== null &&
    current.isFile() &&
    current.dev === read.dev &&
    current.ino === read.ino
  );
}

async function rewritePage(
  directory: string,
  realDirectory: string,
  run: string,
  client: string,
  name: string,
): Promise<boolean> {
  const file = path.join(directory, name);
  const read = await readRegularFile(file, MAX_PAGE_BYTES);
  if (read === null || !mentionsRun(read.text, run)) return false;
  const result = inlineClient(read.text, run, client, MAX_PAGE_BYTES);
  if (result.tooLarge || result.blocks === 0 || result.html === read.text) return false;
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
    if (!(await unchanged(directory, realDirectory, file, read))) {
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
  const realDirectory = await plainRealDirectory(directory);
  if (realDirectory === null) throw new Error("the live directory does not resolve inside its parent");
  const rewritten: string[] = [];
  for (const name of (await readdir(directory)).sort()) {
    if (name.startsWith(".") || !PAGE_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
    try {
      if (await rewritePage(directory, realDirectory, run, client, name)) rewritten.push(name);
    } catch {
      // Skipped: unreadable, or changed underneath the rewrite.
    }
  }
  return rewritten;
}

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rename, rm } from "node:fs/promises";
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

const PAGE_EXTENSIONS = new Set([".html", ".htm"]);

/** Make script text safe to place between `<script>` and `</script>`. */
function scriptText(source: string): string {
  return source.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
}

/**
 * Replace each `<script src="<run>.live.js"></script>` and each existing
 * `data-bb-live="<run>"` block in `html` with an inline block holding `client`.
 * `run` matches RUN_NAME_PATTERN, so it needs no escaping in a pattern.
 */
export function inlineClient(html: string, run: string, client: string): { html: string; blocks: number } {
  const block = `<script data-bb-live="${run}">\n${scriptText(client)}\n</script>`;
  const file = `${run}\\.live\\.js`;
  // Existing blocks first, so a block made from a script tag is not matched again.
  const patterns = [
    new RegExp(`<script\\b[^>]*\\bdata-bb-live\\s*=\\s*(["'])${run}\\1[^>]*>[\\s\\S]*?</script\\s*>`, "gi"),
    new RegExp(`<script\\b[^>]*\\bsrc\\s*=\\s*(["']?)(?:\\./)?${file}\\1(?=[\\s>])[^>]*>\\s*</script\\s*>`, "gi"),
  ];
  let blocks = 0;
  let result = html;
  for (const pattern of patterns) {
    result = result.replace(pattern, () => {
      blocks += 1;
      return block;
    });
  }
  return { html: result, blocks };
}

async function readRegularFile(file: string, maxBytes: number): Promise<string | null> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "EMLINK") return null;
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maxBytes) return null;
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/** Read the run's client back from disk, so the key never has to pass through the server. */
export function readClient(clientFile: string): Promise<string | null> {
  return readRegularFile(clientFile, MAX_CLIENT_BYTES);
}

/**
 * Inline `client` into every page directly in `directory` that includes or
 * already carries the run's client. Symlinks, non-files and pages that would
 * grow past MAX_PAGE_BYTES are left alone. Returns the pages rewritten.
 */
export async function inlineIntoPages(directory: string, run: string, client: string): Promise<string[]> {
  const rewritten: string[] = [];
  for (const name of (await readdir(directory)).sort()) {
    if (name.startsWith(".") || !PAGE_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
    const file = path.join(directory, name);
    const html = await readRegularFile(file, MAX_PAGE_BYTES);
    if (html === null) continue;
    const result = inlineClient(html, run, client);
    if (result.blocks === 0 || result.html === html) continue;
    if (Buffer.byteLength(result.html) > MAX_PAGE_BYTES) continue;
    const mode = (await lstat(file)).mode & 0o777;
    const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    try {
      await handle.writeFile(result.html, "utf8");
    } finally {
      await handle.close();
    }
    try {
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    rewritten.push(name);
  }
  return rewritten;
}

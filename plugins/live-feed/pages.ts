import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { printable } from "./names.js";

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
/**
 * O_NONBLOCK keeps an open of a named pipe from waiting for a writer; it has
 * no effect on regular files, and anything that is not one is skipped.
 */
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;


/** The characters HTML treats as whitespace inside tags (not JS `\s`, which also matches VT, NBSP and U+FEFF). */
function isHtmlSpace(char: string): boolean {
  return char === "\t" || char === "\n" || char === "\f" || char === "\r" || char === " ";
}

function isAsciiAlpha(char: string): boolean {
  return (char >= "a" && char <= "z") || (char >= "A" && char <= "Z");
}

function isTagNameEnd(char: string): boolean {
  return char === "/" || char === ">" || isHtmlSpace(char);
}

/** Lowercase ASCII letters only, as HTML does for tag and attribute names, so the length never changes. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 32));
}

/** Make script text safe to place between `<script>` and `</script>`. */
function scriptText(source: string): string {
  return source.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
}

interface Tag {
  /** ASCII-lowercased tag name. */
  name: string;
  /** Index of the `>` that ends the tag. */
  end: number;
  selfClosing: boolean;
  /** Raw attribute values keyed by ASCII-lowercased name; the first of duplicate names wins, as in HTML. */
  attributes: Map<string, string>;
}

const enum TagState {
  BeforeAttributeName,
  AttributeName,
  AfterAttributeName,
  BeforeAttributeValue,
  UnquotedValue,
  AfterQuotedValue,
  SelfClosing,
}

/**
 * Read the start or end tag whose name begins at `from`, just after `<` or
 * `</`, with the HTML tokenizer's tag name and attribute states: the name
 * runs to the first whitespace, `/` or `>`; `=` starts a value only after an
 * attribute name; and a quoted value is skipped whole, so a `>` inside it
 * does not end the tag. Null when the input ends inside the tag.
 */
function readTag(html: string, from: number): Tag | null {
  let at = from;
  while (at < html.length && !isTagNameEnd(html[at]!)) at += 1;
  const name = asciiLower(html.slice(from, at));
  const attributes = new Map<string, string>();
  let state = TagState.BeforeAttributeName;
  let nameStart = 0;
  let valueStart = 0;
  let current: string | null = null;
  const startName = (end: number) => {
    const attribute = asciiLower(html.slice(nameStart, end));
    current = attributes.has(attribute) ? null : attribute;
    if (current !== null) attributes.set(current, "");
  };
  const setValue = (start: number, end: number) => {
    if (current !== null) attributes.set(current, html.slice(start, end));
  };
  const finish = (end: number, selfClosing: boolean): Tag => ({ name, end, selfClosing, attributes });
  for (; at < html.length; at += 1) {
    const char = html[at]!;
    switch (state) {
      case TagState.BeforeAttributeName:
        if (isHtmlSpace(char)) break;
        if (char === "/") state = TagState.SelfClosing;
        else if (char === ">") return finish(at, false);
        else {
          // Any other character, `=` included, starts an attribute name.
          nameStart = at;
          state = TagState.AttributeName;
        }
        break;
      case TagState.AttributeName:
        if (isTagNameEnd(char)) {
          startName(at);
          state = TagState.AfterAttributeName;
          at -= 1;
        } else if (char === "=") {
          startName(at);
          state = TagState.BeforeAttributeValue;
        }
        break;
      case TagState.AfterAttributeName:
        if (isHtmlSpace(char)) break;
        if (char === "/") state = TagState.SelfClosing;
        else if (char === "=") state = TagState.BeforeAttributeValue;
        else if (char === ">") return finish(at, false);
        else {
          nameStart = at;
          state = TagState.AttributeName;
        }
        break;
      case TagState.BeforeAttributeValue:
        if (isHtmlSpace(char)) break;
        if (char === '"' || char === "'") {
          const close = html.indexOf(char, at + 1);
          if (close === -1) return null;
          setValue(at + 1, close);
          at = close;
          state = TagState.AfterQuotedValue;
        } else if (char === ">") return finish(at, false);
        else {
          valueStart = at;
          state = TagState.UnquotedValue;
        }
        break;
      case TagState.UnquotedValue:
        if (isHtmlSpace(char)) {
          setValue(valueStart, at);
          state = TagState.BeforeAttributeName;
        } else if (char === ">") {
          setValue(valueStart, at);
          return finish(at, false);
        }
        break;
      case TagState.AfterQuotedValue:
        if (isHtmlSpace(char)) state = TagState.BeforeAttributeName;
        else if (char === "/") state = TagState.SelfClosing;
        else if (char === ">") return finish(at, false);
        else {
          state = TagState.BeforeAttributeName;
          at -= 1;
        }
        break;
      case TagState.SelfClosing:
        if (char === ">") return finish(at, true);
        state = TagState.BeforeAttributeName;
        at -= 1;
        break;
    }
  }
  return null;
}

/** Whether an end tag for `name` (any ASCII case), followed by whitespace, `/` or `>`, starts at `at`. */
function isEndTagOf(html: string, at: number, name: string): boolean {
  return (
    html.startsWith("</", at) &&
    asciiLower(html.slice(at + 2, at + 2 + name.length)) === name &&
    isTagNameEnd(html.charAt(at + 2 + name.length))
  );
}

/** Index of the end tag that closes a raw-text or RCDATA element named `name` whose content starts at `from`, or -1. */
function rawTextEnd(html: string, name: string, from: number): number {
  for (let at = html.indexOf("</", from); at !== -1; at = html.indexOf("</", at + 2)) {
    if (isEndTagOf(html, at, name)) return at;
  }
  return -1;
}

/**
 * Index of the `</script` that closes a script whose content starts at
 * `from`, or -1. Follows HTML's script data states: after `<!--`, a nested
 * `<script` makes the next `</script` belong to it, until `-->`.
 */
function scriptEnd(html: string, from: number): number {
  let state: "data" | "escaped" | "doubleEscaped" = "data";
  let dashes = 0;
  for (let at = from; at < html.length; at += 1) {
    if (state === "data") {
      at = html.indexOf("<", at);
      if (at === -1) return -1;
      if (isEndTagOf(html, at, "script")) return at;
      if (html.startsWith("<!--", at)) {
        state = "escaped";
        dashes = 2;
        at += 3;
      }
      continue;
    }
    const char = html[at]!;
    if (char === "-") {
      dashes += 1;
      continue;
    }
    if (char === ">" && dashes >= 2) {
      state = "data";
      dashes = 0;
      continue;
    }
    dashes = 0;
    if (char !== "<") continue;
    if (state === "escaped") {
      if (isEndTagOf(html, at, "script")) return at;
      if (asciiLower(html.slice(at + 1, at + 7)) === "script" && isTagNameEnd(html.charAt(at + 7))) {
        state = "doubleEscaped";
        at += 7;
      }
    } else if (isEndTagOf(html, at, "script")) {
      state = "escaped";
      at += 8;
    }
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

/** Elements whose content HTML reads as text up to their own end tag, so anything that looks like a tag inside them is not one. */
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"]);

/** HTML start tags that end SVG or MathML content and are then read as HTML (`font` only with color, face or size). */
const FOREIGN_BREAKOUT = new Set(
  "b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var".split(" "),
);

/** SVG and MathML elements whose child start tags HTML reads as HTML again. */
const INTEGRATION_POINTS = new Set(["foreignobject", "desc", "title", "mi", "mo", "mn", "ms", "mtext", "annotation-xml"]);

/** Start tags whose meaning inside `<select>` differs between parsers that follow the older and the current HTML select rules. */
const SELECT_AMBIGUOUS = new Set([...RAW_TEXT_ELEMENTS, "plaintext", "svg", "math", "template"].filter((name) => name !== "script" && name !== "textarea"));

/** Whether `html` mentions the run's client at all; pages that do not are never parsed. */
export function mentionsRun(html: string, run: string): boolean {
  return html.includes(`${run}.live.js`) || html.includes("data-bb-live");
}

export interface Inlined {
  html: string;
  blocks: number;
  /** Set when the result would pass `maxLength`; `html` is then the input unchanged. */
  tooLarge: boolean;
  /** Set when the page has a `<frameset>` start tag; `html` is then the input unchanged. */
  frameset: boolean;
  /** Where and why the scan stopped before the end of the page, or null; blocks before that point are still replaced. */
  stopped: string | null;
}

/** A tag name as a note shows it: at most 32 characters, with unprintable characters replaced. */
function shown(name: string): string {
  const clean = printable(name);
  return clean.length > 32 ? `${clean.slice(0, 32)}...` : clean;
}

function lineAt(html: string, at: number): number {
  let line = 1;
  for (let newline = html.indexOf("\n"); newline !== -1 && newline < at; newline = html.indexOf("\n", newline + 1)) line += 1;
  return line;
}

/**
 * Replace each `<script src="<run>.live.js"></script>` and each existing
 * `data-bb-live="<run>"` block in `html` with an inline block holding
 * `client`.
 *
 * One linear pass that tokenizes as HTML does wherever that decides what is a
 * tag: comments (with `<!-->` and `--!>`), declarations, attribute states in
 * start and end tags, the content of script (with its escape states), style,
 * textarea, title and the other raw-text elements, and SVG and MathML content
 * (with CDATA sections), where nothing is replaced. The pass stops, keeping
 * what it has replaced so far, wherever parsers could disagree on what
 * follows: `<plaintext>`, an HTML start tag inside an SVG or
 * MathML integration point, an end tag that closes foreign content through
 * an HTML element, raw-text, foreign or template start tags inside
 * `<select>`, and `<col>` or `<colgroup>` inside `<template>`, after which
 * the parser ignores script, style and textarea start tags. So
 * text that only looks like a marker is never replaced. A page that mentions a
 * `<frameset>` start tag, which can discard the body before it, is returned
 * unchanged,
 * and so is one whose output would exceed `maxLength` characters, as soon as
 * that is known.
 */
export function inlineClient(html: string, run: string, client: string, maxLength = Number.POSITIVE_INFINITY): Inlined {
  // A frameset can discard the body parsed before it, blocks included, even past where the scan stops.
  if (/<frameset[\t\n\f\r />]/i.test(html)) return { html, blocks: 0, tooLarge: false, frameset: true, stopped: null };
  const block = `<script data-bb-live="${run}">\n${scriptText(client)}\n</script>`;
  const parts: string[] = [];
  let copied = 0;
  let length = 0;
  let blocks = 0;
  /** Open SVG and MathML elements, innermost last; empty in HTML content. */
  const foreign: string[] = [];
  let inSelect = false;
  /** Open `<template>` elements in HTML content. */
  let templates = 0;
  let stopped: string | null = null;
  let at = html.indexOf("<");
  const stop = (reason: string) => {
    stopped = `${reason}, at line ${lineAt(html, at)}`;
  };
  while (at !== -1) {
    const next = html.charAt(at + 1);
    if (html.startsWith("<!--", at)) {
      const end = commentEnd(html, at);
      if (end === -1) {
        stop("the page ends inside a comment");
        break;
      }
      at = html.indexOf("<", end);
      continue;
    }
    if (foreign.length > 0 && html.startsWith("<![CDATA[", at)) {
      const end = html.indexOf("]]>", at + 9);
      if (end === -1) {
        stop("the page ends inside a CDATA section");
        break;
      }
      at = html.indexOf("<", end + 3);
      continue;
    }
    if (next === "!" || next === "?" || (next === "/" && !isAsciiAlpha(html.charAt(at + 2)))) {
      const end = html.indexOf(">", at + 2);
      if (end === -1) {
        stop("the page ends inside a declaration");
        break;
      }
      at = html.indexOf("<", end + 1);
      continue;
    }
    if (next === "/") {
      const tag = readTag(html, at + 2);
      if (tag === null) {
        stop("the page ends inside an end tag");
        break;
      }
      if (foreign.length > 0) {
        if (tag.name === "br" || tag.name === "p") foreign.length = 0;
        else {
          const open = foreign.lastIndexOf(tag.name);
          if (open === -1) {
            stop(`</${shown(tag.name)}> could close SVG or MathML content through an HTML element`);
            break;
          }
          foreign.length = open;
        }
      } else if (tag.name === "select") inSelect = false;
      else if (tag.name === "template" && templates > 0) templates -= 1;
      at = html.indexOf("<", tag.end + 1);
      continue;
    }
    if (!isAsciiAlpha(next)) {
      at = html.indexOf("<", at + 1);
      continue;
    }
    const tag = readTag(html, at + 1);
    if (tag === null) {
      stop("the page ends inside a start tag");
      break;
    }
    const { name } = tag;
    if (foreign.length > 0) {
      const breaksOut =
        FOREIGN_BREAKOUT.has(name) ||
        (name === "font" && (tag.attributes.has("color") || tag.attributes.has("face") || tag.attributes.has("size")));
      const parent = foreign[foreign.length - 1]!;
      if (INTEGRATION_POINTS.has(parent)) {
        stop(`<${shown(name)}> inside SVG or MathML <${shown(parent)}>, which reads HTML again`);
        break;
      }
      if (!breaksOut) {
        if (!tag.selfClosing) foreign.push(name);
        at = html.indexOf("<", tag.end + 1);
        continue;
      }
      // The tag closes all open foreign content and is then read as HTML.
      foreign.length = 0;
    }
    if (name === "plaintext") {
      stop("<plaintext>");
      break;
    }
    if (inSelect && SELECT_AMBIGUOUS.has(name)) {
      stop(`<${shown(name)}> inside <select>`);
      break;
    }
    if (templates > 0 && (name === "col" || name === "colgroup")) {
      stop(`<${shown(name)}> inside <template>`);
      break;
    }
    // Counted even when self-closing, which HTML ignores for template.
    if (name === "template") templates += 1;
    // A `<select>` inside one closes it; other tags that may close it are treated as if they do not.
    if (name === "select") inSelect = !inSelect;
    if (name === "svg" || name === "math") {
      if (!tag.selfClosing) foreign.push(name);
      at = html.indexOf("<", tag.end + 1);
      continue;
    }
    if (!RAW_TEXT_ELEMENTS.has(name)) {
      at = html.indexOf("<", tag.end + 1);
      continue;
    }
    const close = name === "script" ? scriptEnd(html, tag.end + 1) : rawTextEnd(html, name, tag.end + 1);
    if (close === -1) {
      stop(`the page ends inside <${shown(name)}>`);
      break;
    }
    const closeTag = readTag(html, close + 2);
    if (closeTag === null) {
      stop(`the page ends inside </${shown(name)}>`);
      break;
    }
    if (name === "script") {
      const src = tag.attributes.get("src");
      const ours =
        tag.attributes.get("data-bb-live") === run ||
        ((src === `${run}.live.js` || src === `./${run}.live.js`) && /^[\t\n\f\r ]*$/.test(html.slice(tag.end + 1, close)));
      if (ours) {
        length += at - copied + block.length;
        if (length + (html.length - closeTag.end - 1) > maxLength) return { html, blocks: 0, tooLarge: true, frameset: false, stopped: null };
        parts.push(html.slice(copied, at), block);
        copied = closeTag.end + 1;
        blocks += 1;
      }
    }
    at = html.indexOf("<", closeTag.end + 1);
  }
  if (blocks === 0) return { html, blocks, tooLarge: false, frameset: false, stopped };
  parts.push(html.slice(copied));
  return { html: parts.join(""), blocks, tooLarge: false, frameset: false, stopped };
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
): Promise<PageOutcome> {
  const file = path.join(directory, name);
  const read = await readRegularFile(file, MAX_PAGE_BYTES);
  if (read === null) return { rewritten: false, note: "not a regular file of at most 5 MiB" };
  if (!mentionsRun(read.text, run)) return { rewritten: false, note: null };
  const result = inlineClient(read.text, run, client, MAX_PAGE_BYTES);
  if (result.frameset) return { rewritten: false, note: "has a <frameset>, which can drop the body before it" };
  const tooLarge = { rewritten: false, note: "would pass 5 MiB with the client inline" };
  if (result.tooLarge || Buffer.byteLength(result.html) > MAX_PAGE_BYTES) return tooLarge;
  const stopped = result.stopped === null ? null : `stopped early (${result.stopped}); no script tag after that point was inlined`;
  if (result.blocks === 0) {
    return { rewritten: false, note: stopped ?? `has no <script src="${run}.live.js"></script> that HTML would run` };
  }
  if (result.html === read.text) return { rewritten: false, note: stopped };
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
      return { rewritten: false, note: "changed while it was being rewritten" };
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return { rewritten: true, note: stopped };
}

interface PageOutcome {
  rewritten: boolean;
  /** Why the page was left alone or only partly inlined; null when there is nothing to report. */
  note: string | null;
}

export interface PageNote {
  page: string;
  note: string;
}

export interface InlinedPages {
  /** Pages rewritten with the client. */
  pages: string[];
  /** Pages that mention the run but were left alone or only partly inlined, with the reason. */
  notes: PageNote[];
}

/**
 * Inline `client` into every page directly in `directory` that includes or
 * already carries the run's client. Symlinks, non-files, pages that cannot
 * be read and pages that would grow past MAX_PAGE_BYTES are left alone, each
 * on its own, so one bad page does not stop the rest. Returns the pages
 * rewritten and a note for each page left alone or only partly inlined.
 */
export async function inlineIntoPages(directory: string, run: string, client: string): Promise<InlinedPages> {
  const realDirectory = await plainRealDirectory(directory);
  if (realDirectory === null) throw new Error("the live directory does not resolve inside its parent");
  const pages: string[] = [];
  const notes: PageNote[] = [];
  for (const name of (await readdir(directory)).sort()) {
    if (name.startsWith(".") || !PAGE_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
    try {
      const outcome = await rewritePage(directory, realDirectory, run, client, name);
      if (outcome.rewritten) pages.push(name);
      if (outcome.note !== null) notes.push({ page: name, note: outcome.note });
    } catch (error) {
      notes.push({ page: name, note: `could not be rewritten: ${(error as NodeJS.ErrnoException).code ?? "error"}` });
    }
  }
  return { pages, notes };
}

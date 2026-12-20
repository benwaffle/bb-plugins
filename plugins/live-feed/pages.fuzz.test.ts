import { runInContext, createContext } from "node:vm";
import { parse } from "parse5";
import { describe, expect, it } from "vitest";
import { frozenClientSource } from "./client.js";
import { inlineClient } from "./pages.js";

/**
 * parse5 implements the WHATWG HTML parser, so it serves as the oracle for
 * where an inlined block really ends up.
 */

const HTML_NS = "http://www.w3.org/1999/xhtml";
const SENTINEL = "SENTINEL_CLIENT";
const CLIENT = `window.${SENTINEL} = 1;`;
const MARKER = '<script src="build.live.js"></script>';

interface Node {
  nodeName: string;
  tagName?: string;
  namespaceURI?: string;
  attrs?: { name: string; value: string }[];
  value?: string;
  data?: string;
  childNodes?: Node[];
  content?: Node;
}

function children(node: Node): Node[] {
  return [...(node.childNodes ?? []), ...(node.content ? [node.content] : [])];
}

function textOf(node: Node): string {
  return (node.childNodes ?? []).map((child) => child.value ?? "").join("");
}

/**
 * inline-vis wraps a page before the frame renders it: its head markup goes
 * after the first `<head` start tag found outside comments, raw-text elements
 * and templates, matched by pattern, so even one inside an attribute value.
 * This mirrors `frameDocument` in bb's plugins/inline-vis/frame.ts.
 */
function frameDocument(html: string): string {
  let scan = html.replace(
    /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let at = 0;
  for (const match of scan.matchAll(/<(\/?)template(?:\s[^>]*)?\/?>/gi)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index;
    } else if (depth > 0 && --depth === 0) {
      const end = match.index + match[0].length;
      parts.push(scan.slice(at, start), " ".repeat(end - start));
      at = end;
    }
  }
  if (depth > 0) {
    parts.push(scan.slice(at, start), " ".repeat(scan.length - start));
    at = scan.length;
  }
  parts.push(scan.slice(at));
  scan = parts.join("");
  const markup = [
    /<meta\s[^>]*charset/i.test(scan.slice(0, 4096)) ? "" : '<meta charset="utf-8">',
    /<meta\s[^>]*name\s*=\s*["']?viewport/i.test(scan) ? "" : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    /<base\s/i.test(scan) ? "" : '<base href="https://bb.invalid/api/v1/threads/t/thread-storage/files/live/page.html">',
    '<style id="bb-theme">:root { color-scheme: dark; }</style>',
    "<script>window.bbFrame = true;</script>",
  ].join("");
  for (const pattern of [/<head(?:\s[^>]*)?>/i, /<html(?:\s[^>]*)?>/i]) {
    const open = pattern.exec(scan);
    if (open) {
      const at = open.index + open[0].length;
      const inserted = pattern.source.startsWith("<head") ? markup : `<head>${markup}</head>`;
      return html.slice(0, at) + inserted + html.slice(at);
    }
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return `${html.slice(0, doctype[0].length)}<head>${markup}</head>${html.slice(doctype[0].length)}`;
  return `<!doctype html><head>${markup}</head>${html}`;
}

/**
 * Event data that tries every way out of where a misplaced block can land:
 * attributes, markup, comments, strings and template literals. The script
 * payloads end in `(function(){//` so that, if they escape, the rest of the
 * client still parses as the body of that function and the script runs.
 */
const HOSTILE = [
  `x' onfocus=flag=1 autofocus x='`,
  `"><img src=x onerror=flag=1>`,
  "</textarea></style></title><img src=x onerror=flag=1>",
  "--><img src=x onerror=flag=1>",
  "*/;flag=1;(function(){//",
  "`;flag=1;(function(){//",
  "${flag=1}`;(function(){//",
  "${flag=1}",
  `";flag=1;(function(){//`,
  "';flag=1;(function(){//",
  "/;flag=1;(function(){//",
  "\u2028;flag=1;(function(){//",
];
/** One frozen client per payload, so one payload cannot break the syntax another needs. */
const FROZEN_CLIENTS = HOSTILE.map((data) => frozenClientSource("build", [{ id: 1, data: "ok" }, { id: 2, data }], 1));
const FROZEN = frozenClientSource("build", HOSTILE.map((data, i) => ({ id: i + 1, data })), 1);
const sandbox = createContext({ flag: 0 });

/** Problems that event data in the frozen client causes once `html` is parsed: handlers, injected elements, or script that runs it. */
function hostileEffects(html: string): string[] {
  const problems: string[] = [];
  const visit = (node: Node) => {
    if (node.tagName === "img") problems.push("an injected <img>");
    for (const attr of node.attrs ?? []) if (/^on/i.test(attr.name)) problems.push(`a ${attr.name} handler on <${node.tagName}>`);
    if (node.tagName === "script" && node.namespaceURI === HTML_NS) {
      sandbox.flag = 0;
      try {
        runInContext(textOf(node), sandbox, { timeout: 100 });
      } catch {
        // Syntax and reference errors are expected; only the flag matters.
      }
      if (sandbox.flag !== 0) problems.push("a script ran event data");
    }
    children(node).forEach(visit);
  };
  visit(parse(html) as unknown as Node);
  return problems;
}

/** Problems with where parse5 puts the blocks `inlineClient` wrote into `html`, or an empty list. */
function misplacements(html: string): string[] {
  const { html: out, blocks } = inlineClient(html, "build", CLIENT);
  const problems: string[] = [];
  let found = 0;
  const visit = (node: Node) => {
    for (const attr of node.attrs ?? []) {
      if (attr.name.includes(SENTINEL) || attr.value.includes(SENTINEL)) problems.push(`client in attribute of <${node.tagName}>`);
    }
    if (node.nodeName === "#comment" && node.data!.includes(SENTINEL)) problems.push("client in a comment");
    if (node.tagName === "script" && node.namespaceURI === HTML_NS && node.attrs!.some((a) => a.name === "data-bb-live" && a.value === "build")) {
      if (textOf(node) === `\n${CLIENT}\n`) {
        found += 1;
        return;
      }
    }
    if (node.nodeName === "#text" && node.value!.includes(SENTINEL)) problems.push("client in text");
    children(node).forEach(visit);
  };
  visit(parse(out) as unknown as Node);
  if (found !== blocks) problems.push(`${blocks} block(s) written, ${found} parsed as scripts`);
  return problems;
}

/** A small seeded generator, so a failure names a case that can be replayed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  MARKER, MARKER, MARKER, "<", ">", "</", "/", "/>", "=", " = ", "==", "'", '"', " ", "\t", "\n", "\v", "\u00a0", "\ufeff", "İ",
  "x", "a", "title='", 'title="', "a=", "b", "<!--", "-->", "--!>", "--", "-", "<!", "<?", "<!-->", "<!--->", "<![CDATA[", "]]>",
  "<!DOCTYPE html>", "<a", "<div", "<p", "<br", "<font color=x>", "<font>", "<script>", "</script>", "<script", "</script",
  "<style>", "</style>", "<textarea>", "</textarea>", "<title>", "</title>", "<xmp>", "</xmp>", "<iframe>", "</iframe>",
  "<noscript>", "</noscript>", "<noembed>", "<noframes>", "<plaintext>", "<template>", "</template>", "<table>", "<td>",
  "<select>", "</select>", "<option>", "<input>", "<svg>", "</svg>", "<math>", "</math>", "<foreignObject>", "</foreignObject>",
  "<desc>", "<mi>", "</mi>", "<g>", "</g>", "<frameset>", "</p>", "</br>", "</div>", '<script data-bb-live="build">old</script>',
  "<col>", "<colgroup>", "<template>", "</template>", "<template/>", "<select><template>", "<head>", '<p title="<head>" x="',
  "<script>/*", "*/</script>", "<script>`", "`</script>",
  "<script:x>", "<style_x>", `<a${"x".repeat(40)}`, "<xİ>", "<SCRIPT ", "src=build.live.js", "></script>",
];

function generate(next: () => number): string {
  const count = 1 + Math.floor(next() * 14);
  let html = "";
  for (let i = 0; i < count; i += 1) html += PIECES[Math.floor(next() * PIECES.length)];
  return html;
}

describe("inlineClient against an HTML parser", () => {
  it("places every block where parse5 reads a script, for the reviewed cases", () => {
    for (const html of [
      `<xİ>='><p title='>${MARKER}'>`,
      `<a ='><p title='>${MARKER}'>`,
      `<a/='><p title='>${MARKER}'>`,
      `<a b=='><p title='>${MARKER}'>`,
      `<a b= = '><p title='>${MARKER}'>`,
      `<a${"x".repeat(40)}='><p title='>${MARKER}'>`,
      `</div title='>${MARKER}'>`,
      `<textarea>x</textarea title='>${MARKER}'>`,
      `<div a=\v'x><p title='>${MARKER}'>`,
      `<div a=\u00a0'x><p title='>${MARKER}'>`,
      `<script:x><textarea></script>${MARKER}</textarea>`,
      `<svg><style>${MARKER}</style></svg>`,
      `<svg><p>${MARKER}`,
      `<math><mi><textarea>${MARKER}</textarea></mi></math>`,
      `<script><!--<script></script>${MARKER}</script>-->`,
      `<select><style>${MARKER}</style></select>`,
      `<template><col>${MARKER}`,
      `<select><template></select></template><style><input title='</style>${MARKER}'>`,
    ]) {
      expect(misplacements(html), JSON.stringify(html)).toEqual([]);
    }
  });

  it("still inlines ordinary pages", () => {
    for (const html of [
      `<!doctype html><html><head>${MARKER}</head><body><svg><rect/></svg></body></html>`,
      `<svg><title>chart</title><g><text>a</text></g></svg><div>${MARKER}</div>`,
      `<select><option>a</option></select>${MARKER}`,
      `<script>if (a < b) x = "</p>";</script>${MARKER}`,
    ]) {
      const { blocks } = inlineClient(html, "build", CLIENT);
      expect(blocks, html).toBe(1);
      expect(misplacements(html), html).toEqual([]);
    }
  });

  it("lets event data do nothing, before and after inline-vis frames the page, for random pages", () => {
    const next = random(59);
    for (let i = 0; i < 10_000; i += 1) {
      const out = inlineClient(generate(next), "build", FROZEN_CLIENTS[i % FROZEN_CLIENTS.length]!).html;
      for (const html of [out, frameDocument(out)]) {
        const problems = hostileEffects(html);
        if (problems.length > 0) expect.fail(`case ${i}: ${JSON.stringify(html)}: ${problems.join("; ")}`);
      }
    }
  }, 60_000);

  it("places every block where parse5 reads a script, for random pages", () => {
    const next = random(56);
    for (let i = 0; i < 30_000; i += 1) {
      const html = generate(next);
      const problems = misplacements(html);
      if (problems.length > 0) expect.fail(`case ${i}: ${JSON.stringify(html)}: ${problems.join("; ")}`);
    }
  }, 60_000);
});

describe("frozen client in the wrong place", () => {
  it("contains no single quote, backtick, comment end or end tag of its own", () => {
    expect(FROZEN).not.toMatch(/'|`|-->|--!>|<\//);
  });

  it("escapes event data losslessly, as a browser evaluates the client", () => {
    const texts = [...HOSTILE, "a\\\"b\\", "\\\\\"", "\ud800", "\\u003c", "é 漢字 😀", "tab\tnul\u0000", "__proto__", "constructor", "toString"];
    // JSON.parse, as a live page does, so `__proto__` is a plain key here too.
    const events = JSON.parse(JSON.stringify(texts.map((data, i) => ({ id: i, data: { [data]: data, nested: [{ [data]: 1 }] } }))));
    const source = /var events = (.*);\n/.exec(frozenClientSource("build", events, 0))![1]!;
    const evaluated = runInContext(`(${source})`, createContext({}));
    expect(JSON.stringify(evaluated)).toBe(JSON.stringify(events));
    expect(Object.keys(evaluated[texts.indexOf("__proto__")].data)).toEqual(["__proto__", "nested"]);
  });

  it("escapes one very long string without a regex stack overflow", () => {
    const data = "\u0001".repeat(2 * 1024 * 1024);
    const source = /var events = (.*);\n/.exec(frozenClientSource("build", [{ id: 1, data }], 0))![1]!;
    expect(runInContext(`(${source})`, createContext({}))[0].data).toBe(data);
  });

  it("adds no handler or element and runs no event data wherever the block lands", () => {
    /** Openers and closers of every JS construct a block can land inside, with page text after the block. */
    const js: [string, string][] = [
      ["/* ", " */"],
      ["x = `", "`;"],
      ["x = `${", "}`;"],
      ['x = "', '";'],
      ["x = '", "';"],
      ["x = /", "/;"],
      ["// ", "\n"],
    ];
    const contexts = [
      "<div title='@'>", '<div title="@">', "<div title=@>", "<div @>", "<textarea>@</textarea>", "<style>@</style>", "<!--@-->",
      "<svg>@</svg>", "<title>@</title>",
      ...js.map(([open, close]) => `<script>${open}@${close}</script>`),
      // After `<!--<script>`, the block's own `</script>` does not end the page script, so the page text after it is script too.
      ...js.map(([open, close]) => `<script><!--<script>\n${open}@${close}\n--></script>`),
    ];
    for (const client of FROZEN_CLIENTS) {
      const block = `<script data-bb-live="build">\n${client}\n</script>`;
      for (const context of contexts) {
        const html = context.replace("@", () => block);
        for (const page of [html, frameDocument(html)]) expect(hostileEffects(page), page.slice(0, 120)).toEqual([]);
      }
    }
    // The reviewed pages: inlined through the scanner, then framed.
    for (const page of [`<p title="<head>" x="<script>/*">${MARKER}`, `<p title="<head>" x="<script><!--<script>\nx=\`">${MARKER}\`;\n-->">`]) {
      for (const client of FROZEN_CLIENTS) {
        const out = inlineClient(page, "build", client).html;
        expect(hostileEffects(frameDocument(out)), page).toEqual([]);
      }
    }
  });
});

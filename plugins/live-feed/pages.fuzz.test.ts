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

  it("places every block where parse5 reads a script, for random pages", () => {
    const next = random(56);
    for (let i = 0; i < 30_000; i += 1) {
      const html = generate(next);
      const problems = misplacements(html);
      if (problems.length > 0) expect.fail(`case ${i}: ${JSON.stringify(html)}: ${problems.join("; ")}`);
    }
  });
});

describe("frozen client in the wrong place", () => {
  const hostile = [`x' onfocus=alert(1) autofocus x='`, `"><img src=x onerror=alert(1)>`, "</textarea><img src=x onerror=alert(1)>", "--><img src=x onerror=alert(1)>"];
  const client = frozenClientSource("build", hostile.map((data, i) => ({ id: i + 1, data })), 1);

  it("contains no single quote, no comment end and no end tag of its own", () => {
    expect(client).not.toMatch(/'|-->|--!>|<\//);
  });

  it("adds no handler or element wherever the block lands", () => {
    const block = `<script data-bb-live="build">\n${client}\n</script>`;
    for (const context of ["<div title='@'>", '<div title="@">', "<div title=@>", "<div @>", "<textarea>@</textarea>", "<style>@</style>", "<!--@-->", "<svg>@</svg>", "<title>@</title>"]) {
      const tree = parse(context.replace("@", () => block)) as unknown as Node;
      const elements: string[] = [];
      const visit = (node: Node) => {
        if (node.tagName) elements.push(node.tagName);
        for (const attr of node.attrs ?? []) expect(attr.name, context).not.toMatch(/^on/);
        children(node).forEach(visit);
      };
      visit(tree);
      expect(elements, context).not.toContain("img");
    }
  });
});

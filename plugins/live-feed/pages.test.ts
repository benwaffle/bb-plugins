import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { inlineClient, inlineIntoPages, readClient } from "./pages.js";

describe("inlineClient", () => {
  const client = 'window.bbLive = { key: "$&$1" }; // </script> <!-- x';

  it("replaces the run's script tag, however it is quoted", () => {
    for (const tag of [
      '<script src="build.live.js"></script>',
      "<script src='./build.live.js' defer></script>",
      "<script src=build.live.js>\n</script>",
      '<SCRIPT type="text/javascript" SRC="build.live.js"></SCRIPT>',
    ]) {
      const { html, blocks } = inlineClient(`<p>x</p>${tag}<script>bbLive.subscribe({})</script>`, "build", client);
      expect(blocks).toBe(1);
      expect(html).not.toMatch(/src=/i);
      expect(html).toContain('<script data-bb-live="build">');
      expect(html).toContain("<script>bbLive.subscribe({})</script>");
    }
  });

  it("escapes the client so it cannot close its own block, and keeps $ patterns literal", () => {
    const { html } = inlineClient('<script src="build.live.js"></script>', "build", client);
    expect(html).toContain('key: "$&$1"');
    expect(html.match(/<\/script/gi)).toHaveLength(1);
    expect(html).not.toContain("<!--");
  });

  it("refreshes an existing block and leaves other runs alone", () => {
    const first = inlineClient('<script src="build.live.js"></script><script src="other.live.js"></script>', "build", "one()").html;
    const second = inlineClient(first, "build", "two()");
    expect(second.blocks).toBe(1);
    expect(second.html).toContain("two()");
    expect(second.html).not.toContain("one()");
    expect(second.html).toContain('<script src="other.live.js"></script>');
  });

  it("does not match a longer run name", () => {
    expect(inlineClient('<script src="build-2.live.js"></script>', "build", "x").blocks).toBe(0);
    expect(inlineClient('<script src="rebuild.live.js"></script>', "build", "x").blocks).toBe(0);
  });
});

/** Milliseconds `run` takes, the fastest of `tries`, so a busy machine skews it less. */
function fastest(run: () => void, tries = 3): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < tries; i += 1) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

/**
 * Expect scanning to grow linearly with the input: four times the input may
 * take up to ten times as long, where a quadratic scan would take sixteen.
 * A ratio, unlike a fixed budget, holds on a loaded machine; the two sizes
 * are timed in turn, five times each, so load hits both alike. Each `n` is
 * large enough that the small input takes well over the 2 ms floor.
 */
function expectLinear(label: string, make: (n: number) => string, n: number, maxLength?: number): void {
  const small = make(n);
  const large = make(4 * n);
  let smallTime = Number.POSITIVE_INFINITY;
  let largeTime = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 5; i += 1) {
    smallTime = Math.min(smallTime, fastest(() => inlineClient(small, "build", "x()", maxLength), 1));
    largeTime = Math.min(largeTime, fastest(() => inlineClient(large, "build", "x()", maxLength), 1));
  }
  expect(largeTime, label).toBeLessThan(10 * Math.max(smallTime, 2));
}

describe("inlineClient on hostile pages", () => {
  it("stays linear on unclosed and repeated start tags", () => {
    const inputs: [string, (n: number) => string, number][] = [
      ["<script ", (n) => "<script ".repeat(n), 48_000],
      ['<script src="', (n) => '<script src="'.repeat(n), 40_000],
      ["<script> then <script ", (n) => `<script>${"<script ".repeat(n)}`, 300_000],
      ["<!--", (n) => "<!--".repeat(n), 240_000],
      ["unclosed block", (n) => `<script data-bb-live="build">${"a".repeat(n)}`, 8_000_000],
      ["unclosed src tags", (n) => '<script src="build.live.js">'.repeat(n), 300_000],
      ["<a b=x ", (n) => "<a b=x ".repeat(n), 40_000],
      ["<a =", (n) => "<a =".repeat(n), 60_000],
      ["<svg> then <g>", (n) => `<svg>${"<g>".repeat(n)}`, 75_000],
      ["double-escaped script", (n) => `<script><!--${"<script>".repeat(n)}`, 200_000],
      ["<select>", (n) => "<select>".repeat(n), 30_000],
      ["<!--a-->", (n) => `${"<!--a-->".repeat(n)}<script src="build.live.js"></script>`, 120_000],
      ["<!--a--!>", (n) => `${"<!--a--!>".repeat(n)}<script src="build.live.js"></script>`, 120_000],
    ];
    for (const [label, make, n] of inputs) expectLinear(label, make, n);
  });

  it("ignores markers inside comments and inside other scripts", () => {
    const html = [
      '<!-- <script src="build.live.js"></script> -->',
      '<script>const s = \'<script src="build.live.js"></script>\';</script>',
      '<script src="build.live.js"></script>',
    ].join("\n");
    const { html: out, blocks } = inlineClient(html, "build", "x()");
    expect(blocks).toBe(1);
    expect(out).toContain('<!-- <script src="build.live.js"></script> -->');
    expect(out).toContain("const s = '<script src=\"build.live.js\"></script>';");
  });

  it("stops before building an oversized page", () => {
    const page = (n: number) => '<script data-bb-live="build"></script>'.repeat(n);
    const html = page(138_000);
    const result = inlineClient(html, "build", "x".repeat(2_000), 5 * 1024 * 1024);
    expect(result).toEqual({ html, blocks: 0, tooLarge: true, frameset: false, stopped: null });
    // The scan stops where the output passes the cap, so a page four times longer takes about as long.
    const client = "x".repeat(2_000);
    const smallTime = fastest(() => inlineClient(page(138_000), "build", client, 5 * 1024 * 1024));
    const largeTime = fastest(() => inlineClient(page(552_000), "build", client, 5 * 1024 * 1024));
    expect(largeTime).toBeLessThan(3 * Math.max(smallTime, 10));
  });

  it("skips raw-text elements, quoted attributes, declarations and abrupt comments", () => {
    const tag = '<script src="build.live.js"></script>';
    for (const html of [
      `<style>${tag}</style>`,
      `<textarea>${tag}</textarea>`,
      `<title>${tag}</title>`,
      `<noscript>${tag}</noscript>`,
      `<iframe>${tag}</iframe>`,
      `<xmp>${tag}</xmp>`,
      `<div title='${tag}'></div>`,
      `<div data-x="a>${tag}"></div>`,
      `<!-->${tag}`.replace(tag, `<!-- ${tag} --!>`),
      `<plaintext>${tag}`,
      `<!DOCTYPE html "${tag}">`,
    ]) {
      expect(inlineClient(html, "build", "x()").blocks, html).toBe(0);
    }
    // After an abrupt comment, and after a raw-text element closes, the scan resumes.
    expect(inlineClient(`<!-->${tag}`, "build", "x()").blocks).toBe(1);
    expect(inlineClient(`<!--->${tag}`, "build", "x()").blocks).toBe(1);
    expect(inlineClient(`<style>a{}</style >${tag}`, "build", "x()").blocks).toBe(1);
    expect(inlineClient(`<div title="a>b">${tag}</div>`, "build", "x()").blocks).toBe(1);
  });

  it("finds the script tag after many short comments, in both closing forms", () => {
    for (const comment of ["<!--a-->", "<!--a--!>"]) {
      expect(inlineClient(`${comment.repeat(1000)}<script src="build.live.js"></script>`, "build", "x()").blocks, comment).toBe(1);
    }
  });

  it("treats only tab, newline, form feed, carriage return and space as whitespace", () => {
    const tag = '<script src="build.live.js"></script>';
    for (const space of ["\v", "\u00a0", "\ufeff"]) {
      // `a=<space>'x` is an unquoted value, so the marker sits inside the later single-quoted title.
      expect(inlineClient(`<div a=${space}'x><p title='>${tag}'>`, "build", "x()").blocks, JSON.stringify(space)).toBe(0);
      // `</style<space>>` does not close the style element.
      expect(inlineClient(`<style></style${space}>${tag}</style>`, "build", "x()").blocks, JSON.stringify(space)).toBe(0);
    }
  });

  it("reads tag names the way HTML does", () => {
    const tag = '<script src="build.live.js"></script>';
    for (const html of [
      `<script:x><textarea></script>${tag}</textarea>`,
      `<style_x><textarea></style>${tag}</textarea>`,
      `<title.x><textarea></title>${tag}</textarea>`,
    ]) {
      expect(inlineClient(html, "build", "x()").blocks, html).toBe(0);
    }
    expect(inlineClient(`<script:x>${tag}`, "build", "x()").blocks).toBe(1);
  });

  it("leaves a src tag with a body alone", () => {
    expect(inlineClient('<script src="build.live.js">alert(1)</script>', "build", "x()").blocks).toBe(0);
  });
});

describe("inlineIntoPages", () => {
  let directory: string;
  beforeEach(async () => {
    const parent = await mkdtemp(join(tmpdir(), "live-feed-pages-"));
    directory = join(parent, "live");
    await mkdir(directory);
  });

  it("skips named pipes without blocking, and unreadable pages without failing the rest", async () => {
    await promisify(execFile)("mkfifo", [join(directory, "a.html")]);
    await promisify(execFile)("mkfifo", [join(directory, "build.live.js")]);
    await writeFile(join(directory, "locked.html"), '<script src="build.live.js"></script>');
    await chmod(join(directory, "locked.html"), 0o000);
    await writeFile(join(directory, "z.html"), '<script src="build.live.js"></script>', { mode: 0o644 });
    await expect(readClient(join(directory, "build.live.js"))).rejects.toThrow(/not a regular file/);
    expect(await readClient(join(directory, "missing.live.js"))).toBeNull();
    expect((await inlineIntoPages(directory, "build", "x()")).pages).toEqual(["z.html"]);
    expect((await lstat(join(directory, "z.html"))).mode & 0o777).toBe(0o600);
    await chmod(join(directory, "locked.html"), 0o600);
  }, 5000);

  it("says why a page that mentions the run was left alone or only partly inlined", async () => {
    const tag = '<script src="build.live.js"></script>';
    await writeFile(join(directory, "a-frameset.html"), `${tag}<frameset></frameset>`);
    await writeFile(join(directory, "b-partial.html"), `${tag}\n<plaintext>${tag}`);
    await writeFile(join(directory, "c-hidden.html"), `<!-- ${tag} -->`);
    await writeFile(join(directory, "d-template.html"), `<template><col>${tag}</template>`);
    await writeFile(join(directory, "e-long.html"), `${tag}<svg></a\u001b${"x".repeat(100_000)}>${tag}`);
    const { pages, notes } = await inlineIntoPages(directory, "build", "x()");
    expect(pages).toEqual(["b-partial.html", "e-long.html"]);
    expect(notes).toEqual([
      { page: "a-frameset.html", note: "has a <frameset>, which can drop the body before it" },
      { page: "b-partial.html", note: "stopped early (<plaintext>, at line 2); no script tag after that point was inlined" },
      { page: "c-hidden.html", note: 'has no <script src="build.live.js"></script> that HTML would run' },
      { page: "d-template.html", note: "stopped early (<col> inside <template>, at line 1); no script tag after that point was inlined" },
      {
        page: "e-long.html",
        note: `stopped early (</a?${"x".repeat(30)}...> could close SVG or MathML content through an HTML element, at line 1); no script tag after that point was inlined`,
      },
    ]);
  });

  it("does not open pages that never mention the run", async () => {
    await writeFile(join(directory, "big.html"), "<script ".repeat(600_000));
    const started = performance.now();
    expect(await inlineIntoPages(directory, "build", "x()")).toEqual({ pages: [], notes: [] });
    expect(performance.now() - started).toBeLessThan(500);
  });
});

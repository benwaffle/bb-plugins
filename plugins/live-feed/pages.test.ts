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

describe("inlineClient on hostile pages", () => {
  it("stays linear on unclosed and repeated start tags", () => {
    const inputs = [
      "<script ".repeat(48_000),
      '<script src="'.repeat(30_000),
      `<script>${"<script ".repeat(40_000)}`,
      `${"<!--".repeat(60_000)}`,
      `<script data-bb-live="build">${"a".repeat(1_000_000)}`,
      `${'<script src="build.live.js">'.repeat(20_000)}`,
    ];
    for (const html of inputs) {
      const started = performance.now();
      inlineClient(html, "build", "x()");
      expect(performance.now() - started).toBeLessThan(250);
    }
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
    expect(await readClient(join(directory, "build.live.js"))).toBeNull();
    expect(await inlineIntoPages(directory, "build", "x()")).toEqual(["z.html"]);
    expect((await lstat(join(directory, "z.html"))).mode & 0o777).toBe(0o600);
    await chmod(join(directory, "locked.html"), 0o600);
  }, 5000);

  it("does not open pages that never mention the run", async () => {
    await writeFile(join(directory, "big.html"), "<script ".repeat(600_000));
    const started = performance.now();
    expect(await inlineIntoPages(directory, "build", "x()")).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

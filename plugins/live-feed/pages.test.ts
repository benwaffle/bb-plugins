import { describe, expect, it } from "vitest";
import { inlineClient } from "./pages.js";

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

// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useLayoutEffect, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FEED_Z_INDEX, FeedView, MessageCard, PANE_ATTRIBUTE, PANE_CSS, QuietBar, feedColumn, hasCode, hasTable, messageLayout, WorkingLine, newestScrollTop, rememberQuiet, resetQuietCache, workingText } from "./app.js";
import type { Feed, UserMessage, rpcContract } from "./contract.js";

afterEach(cleanup);

function Card({ message }: { message: UserMessage }) {
  const rpc = useRpc<typeof rpcContract>();
  return <MessageCard message={message} rpc={rpc} />;
}

const DECISION: UserMessage = { id: "qm_1", threadId: "thr_1", createdAt: 0, kind: "decision", text: "Which **branch**?", options: ["main", "release"], answer: null };

function feed(quiet: boolean): Feed {
  return { threadId: "thr_1", quiet, entries: [], truncated: false, otherUserIds: [] };
}

describe("MessageCard", () => {
  it("draws every kind in one opaque bubble on the agent's side", () => {
    const messages: UserMessage[] = [
      { id: "qm_m", threadId: "thr_1", createdAt: 0, kind: "markdown", text: "Done." },
      DECISION,
      { id: "qm_s", threadId: "thr_1", createdAt: 0, kind: "status", title: "Workers", text: "ok", tone: "success", items: [] },
      { id: "qm_h", threadId: "thr_1", createdAt: 0, kind: "html", title: null, text: "Chart", html: "<p>x</p>" },
    ];
    for (const message of messages) {
      const view = renderSlot({ component: Card }, { message }, { rpc: {} as never });
      const article = view.container.querySelector<HTMLElement>(`[data-quiet-orchestrator-message="${message.kind}"]`);
      const bubbles = view.container.querySelectorAll<HTMLElement>("[data-quiet-orchestrator-bubble]");
      expect(bubbles).toHaveLength(1);
      expect(article?.className).toContain("mr-auto");
      expect(bubbles[0]?.className).toContain("bg-background");
      expect(bubbles[0]?.className).toContain("border");
      view.unmount();
    }
  });

  it("sends the picked option once and locks the other options", async () => {
    const answers: unknown[] = [];
    const view = renderSlot(
      { component: Card },
      { message: DECISION },
      {
        rpc: {
          answer: (input: { threadId: string; messageId: string; option: string }) => {
            answers.push(input);
            return { ...DECISION, answer: input.option } as UserMessage;
          },
        } as never,
      },
    );
    const release = view.getByRole("button", { name: "release" });
    await act(async () => {
      fireEvent.click(release);
    });
    expect(answers).toEqual([{ threadId: "thr_1", messageId: "qm_1", option: "release" }]);
    expect(view.getByRole("button", { name: "main" })).toHaveProperty("disabled", true);
    fireEvent.click(view.getByRole("button", { name: "main" }));
    expect(answers).toHaveLength(1);
  });

  it("shows an answered decision with its pick pressed", () => {
    const view = renderSlot({ component: Card }, { message: { ...DECISION, answer: "main" } }, { rpc: {} as never });
    expect(view.getByRole("button", { name: "✓ main" }).getAttribute("aria-pressed")).toBe("true");
    expect(view.getByText("Answer sent to the agent")).toBeTruthy();
  });

  it("draws a status card's title, tone, and items", () => {
    const view = renderSlot(
      { component: Card },
      {
        message: {
          id: "qm_2",
          threadId: "thr_1",
          createdAt: 0,
          kind: "status",
          title: "Workers",
          text: "2 of 3 done",
          tone: "warning",
          items: [{ label: "web", tone: "error", note: "CI red" }],
        },
      },
      { rpc: {} as never },
    );
    expect(view.getByText("Workers")).toBeTruthy();
    expect(view.getByText("Needs attention")).toBeTruthy();
    expect(view.getByText("web")).toBeTruthy();
    expect(view.getByText("· CI red")).toBeTruthy();
  });

  it("runs an html message in a script-only sandbox with no same-origin access", () => {
    const view = renderSlot(
      { component: Card },
      { message: { id: "qm_3", threadId: "thr_1", createdAt: 0, kind: "html", title: "Chart", text: "Sizes", html: "<svg id='c'></svg>" } },
      { rpc: {} as never },
    );
    const frame = view.container.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.getAttribute("srcdoc")).toContain("<svg id='c'></svg>");
    expect(frame?.getAttribute("srcdoc")).toContain("default-src 'none'");
  });
});

describe("QuietBar", () => {
  it("draws nothing for a thread that is not quiet", async () => {
    const view = renderSlot({ component: QuietBar }, { threadId: "thr_1", projectId: "p", environment: null }, { rpc: { feed: () => feed(false) } as never });
    await waitFor(() => expect(view.rpcCalls.length).toBeGreaterThan(0));
    expect(view.container.textContent).toBe("");
  });

  it("offers the reveal toggle in a quiet thread and remembers it", async () => {
    window.localStorage.clear();
    const view = renderSlot({ component: QuietBar }, { threadId: "thr_1", projectId: "p", environment: null }, { rpc: { feed: () => feed(true) } as never });
    const show = await view.findByRole("button", { name: "Show activity" });
    fireEvent.click(show);
    expect(view.getByRole("button", { name: "Hide activity" }).getAttribute("aria-pressed")).toBe("true");
    expect(window.localStorage.getItem("quiet-orchestrator:reveal:thr_1")).toBe("1");
  });
});

describe("PANE_CSS", () => {
  it("hides bb's timeline only in a pane showing the feed", () => {
    expect(PANE_CSS).toBe(`[${PANE_ATTRIBUTE}="feed"] [data-scroll-attached] > * { display: none !important; }`);
  });
});

describe("working line", () => {
  it("says what the agent is doing while it works, and only that it works when nothing is known", () => {
    expect(workingText(true, { kind: "tool", text: "Waiting through step 3 of 20" })).toBe("Waiting through step 3 of 20");
    expect(workingText(true, { kind: "reply", text: "Next I run the tests." })).toBe("Next I run the tests.");
    expect(workingText(true, null)).toBe("Working…");
  });

  it("shows waiting workers while idle and nothing otherwise", () => {
    expect(workingText(false, { kind: "workers", text: "Waiting on 2 workers: web, api" })).toBe("Waiting on 2 workers: web, api");
    expect(workingText(false, { kind: "tool", text: "stale" })).toBeNull();
    expect(workingText(false, null)).toBeNull();
  });

  it("draws one truncated line with bb's shine and a pulsing dot", () => {
    const view = renderSlot({ component: WorkingLine }, { working: true, activity: { kind: "tool", text: "Running the tests" } });
    const label = view.getByText("Running the tests");
    expect(label.className).toContain("bb-motion-shine");
    expect(label.className).toContain("truncate");
    expect(view.container.querySelector("[data-quiet-orchestrator-pulse]")).not.toBeNull();
  });
});

describe("newestScrollTop", () => {
  it("scrolls to the end when the newest message fits in the view", () => {
    expect(newestScrollTop({ scrollHeight: 2000, clientHeight: 700, newestTop: 1800 })).toBe(1300);
  });

  it("scrolls to the top of a newest message taller than the view, just below the fade", () => {
    expect(newestScrollTop({ scrollHeight: 2000, clientHeight: 700, newestTop: 900 })).toBe(884);
  });

  it("stays at the top when the content is shorter than the view", () => {
    expect(newestScrollTop({ scrollHeight: 500, clientHeight: 700, newestTop: 300 })).toBe(0);
    expect(newestScrollTop({ scrollHeight: 500, clientHeight: 700, newestTop: null })).toBe(0);
  });
});

describe("FeedView", () => {
  /** Fakes the scroller's layout, which jsdom does not compute, and lets the test fire its resize observers. */
  function renderFeed() {
    const observers: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    const message: UserMessage = { id: "qm_1", threadId: "thr_1", createdAt: 0, kind: "markdown", text: "Done." };
    function TestFeed() {
      const rpc = useRpc<typeof rpcContract>();
      return <FeedView entries={[{ type: "message", message, key: message.id, pending: false }]} truncated={false} rpc={rpc} working={false} activity={null} column={null} />;
    }
    const view = renderSlot({ component: TestFeed }, {});
    const scroller = view.container.querySelector<HTMLElement>(".thread-scrollbar");
    const entry = view.container.querySelector<HTMLElement>("[data-quiet-orchestrator-entry]");
    if (scroller === null || entry === null) throw new Error("feed not rendered");
    const layout = { scrollHeight: 1000, scrollTop: 500 };
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => layout.scrollHeight });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => layout.scrollTop, set: (value: number) => (layout.scrollTop = value) });
    // The newest message starts low in the content, so the end of the feed shows all of it.
    entry.getBoundingClientRect = () => ({ top: layout.scrollHeight - 100 - layout.scrollTop }) as DOMRect;
    const grow = (height: number) => {
      layout.scrollHeight = height;
      for (const observer of observers) observer();
    };
    return { scroller, layout, grow };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps following when a scroll it did not cause reports a stale position", () => {
    // Early in a page's life, before any reader input could have happened.
    vi.spyOn(performance, "now").mockReturnValue(5);
    const { scroller, layout, grow } = renderFeed();
    layout.scrollHeight = 1300;
    fireEvent.scroll(scroller);
    grow(1300);
    expect(layout.scrollTop).toBe(800);
  });

  it("stops following once the reader scrolls up", () => {
    const { scroller, layout, grow } = renderFeed();
    fireEvent.wheel(scroller);
    layout.scrollTop = 200;
    fireEvent.scroll(scroller);
    grow(1600);
    expect(layout.scrollTop).toBe(200);
  });
});

describe("QuietBar in a thread pane", () => {
  /** Puts the slot inside a fake bb pane with the given parts. */
  function paneWith(parts: { viewport: boolean; footer: boolean }) {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    window.localStorage.clear();
    resetQuietCache();
    const pane = document.createElement("div");
    pane.setAttribute("data-split-pane-id", "pane_1");
    const stage = document.createElement("div");
    const column = document.createElement("div");
    column.setAttribute("data-scroll-attached", "");
    if (parts.viewport) {
      const viewport = document.createElement("div");
      viewport.setAttribute("data-page-scroll-viewport", "");
      viewport.append(column);
      stage.append(viewport);
    } else stage.append(column);
    if (parts.footer) {
      const footer = document.createElement("div");
      footer.setAttribute("data-scroll-footer", "");
      stage.append(footer);
    }
    pane.append(stage);
    document.body.append(pane);
    const view = renderSlot({ component: QuietBar }, { threadId: "thr_1", projectId: "p", environment: null }, { rpc: { feed: () => feed(true) } as never });
    // The bar mounts once the feed loads, by which time its slot sits in the pane.
    pane.prepend(view.container);
    return { pane, view };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("hides bb's timeline and draws the feed when every pane part is found", async () => {
    const { pane } = paneWith({ viewport: true, footer: true });
    await waitFor(() => expect(pane.getAttribute(PANE_ATTRIBUTE)).toBe("feed"));
    expect(pane.querySelector("[data-quiet-orchestrator-feed]")).not.toBeNull();
    // Under bb's composer footer (z-index 20), so the menus it opens above the composer are not covered.
    expect(pane.querySelector<HTMLElement>("[data-quiet-orchestrator-feed]")?.style.zIndex).toBe(String(FEED_Z_INDEX));
    expect(FEED_Z_INDEX).toBeLessThan(20);
  });

  it("keeps bb's timeline when bb's composer footer cannot be found", async () => {
    const { pane, view } = paneWith({ viewport: true, footer: false });
    await view.findByRole("button", { name: "Show activity" });
    await waitFor(() => expect(pane.getAttribute(PANE_ATTRIBUTE)).toBe("activity"));
    expect(pane.querySelector("[data-quiet-orchestrator-feed]")).toBeNull();
  });

  it("keeps bb's timeline when bb's scroll viewport cannot be found", async () => {
    const { pane, view } = paneWith({ viewport: false, footer: true });
    await view.findByRole("button", { name: "Show activity" });
    await waitFor(() => expect(pane.getAttribute(PANE_ATTRIBUTE)).toBe("activity"));
    expect(pane.querySelector("[data-quiet-orchestrator-feed]")).toBeNull();
  });
});

describe("QuietBar before the feed loads", () => {
  const MESSAGE: UserMessage = { id: "qm_9", threadId: "thr_1", createdAt: 0, kind: "markdown", text: "Kept from last time" };
  const never = () => new Promise<never>(() => {});

  /** What the pane attribute was at each layout pass after QuietBar's, the last moment before the browser paints. */
  const seen: (string | null)[] = [];
  function Probe() {
    // A child's ref is attached before its parent's layout effect, so the
    // probe finds the pane through its own element.
    const own = useRef<HTMLSpanElement>(null);
    useLayoutEffect(() => {
      seen.push(own.current?.closest("[data-split-pane-id]")?.getAttribute(PANE_ATTRIBUTE) ?? null);
    });
    return <span ref={own} />;
  }

  /** A fake bb pane with QuietBar in its header and every part it looks for. */
  function Pane({ threadId }: { threadId: string }) {
    return (
      <div data-split-pane-id="pane_1">
        <QuietBar threadId={threadId} projectId="p" environment={null} />
        <div>
          <div data-page-scroll-viewport="">
            <div data-scroll-attached="">
              <div>bb timeline row</div>
            </div>
          </div>
          <div data-scroll-footer="" />
        </div>
        <Probe />
      </div>
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    seen.length = 0;
  });

  function start() {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    window.localStorage.clear();
    resetQuietCache();
  }

  it("hides bb's timeline on the first paint of a known quiet thread, before the feed answers", () => {
    start();
    rememberQuiet("thr_1", true);
    const view = renderSlot({ component: Pane }, { threadId: "thr_1" }, { rpc: { feed: never } as never });
    expect(seen[0]).toBe("feed");
    expect(seen.every((value) => value === "feed")).toBe(true);
    expect(view.container.querySelector("[data-quiet-orchestrator-load='loading']")).not.toBeNull();
  });

  it("remembers quiet threads across app starts", async () => {
    start();
    const first = renderSlot({ component: Pane }, { threadId: "thr_1" }, { rpc: { feed: () => feed(true) } as never });
    await first.findByRole("button", { name: "Show activity" });
    first.unmount();
    resetQuietCache();
    seen.length = 0;
    renderSlot({ component: Pane }, { threadId: "thr_1" }, { rpc: { feed: never } as never });
    expect(seen[0]).toBe("feed");
  });

  it("shows a retry inside the feed when the feed fails, never bb's timeline", async () => {
    start();
    rememberQuiet("thr_1", true);
    let fail = true;
    const view = renderSlot(
      { component: Pane },
      { threadId: "thr_1" },
      {
        rpc: {
          feed: () => {
            if (fail) throw new Error("bb timed out");
            return { ...feed(true), entries: [{ type: "message", message: MESSAGE }] };
          },
        } as never,
      },
    );
    const retry = await view.findByRole("button", { name: "Retry" });
    expect(view.container.querySelector<HTMLElement>("[data-split-pane-id]")?.getAttribute(PANE_ATTRIBUTE)).toBe("feed");
    fail = false;
    fireEvent.click(retry);
    expect(await view.findByText("Kept from last time")).toBeTruthy();
  });

  it("shows a thread's last feed at once after the app restarts, then refreshes it", async () => {
    start();
    const first = renderSlot({ component: Pane }, { threadId: "thr_1" }, { rpc: { feed: () => ({ ...feed(true), entries: [{ type: "message", message: MESSAGE }] }) } as never });
    await first.findByText("Kept from last time");
    first.unmount();
    resetQuietCache();
    const fresh: UserMessage = { ...MESSAGE, id: "qm_10", createdAt: 1, text: "Newer" };
    let answer: (value: Feed) => void = () => {};
    const again = renderSlot(
      { component: Pane },
      { threadId: "thr_1" },
      { rpc: { feed: () => new Promise<Feed>((resolve) => (answer = resolve)) } as never },
    );
    expect(again.getByText("Kept from last time")).toBeTruthy();
    expect(again.container.querySelector("[data-quiet-orchestrator-load]")).toBeNull();
    answer({ ...feed(true), entries: [{ type: "message", message: MESSAGE }, { type: "message", message: fresh }] });
    expect(await again.findByText("Newer")).toBeTruthy();
  });

  it("shows a thread's last feed at once when switching back to it", async () => {
    start();
    const first = renderSlot({ component: Pane }, { threadId: "thr_1" }, { rpc: { feed: () => ({ ...feed(true), entries: [{ type: "message", message: MESSAGE }] }) } as never });
    await first.findByText("Kept from last time");
    first.unmount();
    const again = renderSlot({ component: Pane }, { threadId: "thr_1" }, { rpc: { feed: never } as never });
    expect(again.getByText("Kept from last time")).toBeTruthy();
    expect(again.container.querySelector("[data-quiet-orchestrator-load]")).toBeNull();
  });
});

describe("message widths", () => {
  it("finds tables and fenced code blocks, not stray pipes", () => {
    expect(hasTable("| a | b |\n|---|:--:|\n| 1 | 2 |")).toBe(true);
    expect(hasTable("a | b\n--- | ---\n1 | 2")).toBe(true);
    expect(hasTable("Run:\n```sh\nls\n```")).toBe(false);
    expect(hasCode("Run:\n```sh\nls\n```")).toBe(true);
    expect(hasTable("Done, `a | b` piped.\n\n---\n")).toBe(false);
    expect(hasCode("Done.")).toBe(false);
  });

  const message = (text: string, kind: "markdown" | "html" = "markdown"): UserMessage =>
    kind === "html"
      ? { id: "qm_h", threadId: "thr_1", createdAt: 0, kind, text, title: null, html: "<p>x</p>" }
      : { id: "qm_m", threadId: "thr_1", createdAt: 0, kind, text };

  it("keeps prose at a reading width, spans the column for code and html, and sizes a table bubble to its table", () => {
    expect(messageLayout(message("Done."))).toBe("text");
    expect(messageLayout(message("```ts\nx\n```"))).toBe("column");
    expect(messageLayout(message("Chart", "html"))).toBe("column");
    expect(messageLayout(message("| a | b |\n|---|---|\n| 1 | 2 |\n\n```\nx\n```"))).toBe("table");

    const prose = renderSlot({ component: Card }, { message: message("Done.") }, { rpc: {} as never });
    const proseArticle = prose.container.querySelector<HTMLElement>("[data-quiet-orchestrator-message]");
    expect(proseArticle?.className).toContain("max-w-[85%]");
    prose.unmount();

    const table = renderSlot({ component: Card }, { message: message("| a | b |\n|---|---|\n| 1 | 2 |") }, { rpc: {} as never });
    const tableArticle = table.container.querySelector<HTMLElement>("[data-quiet-orchestrator-message]");
    expect(tableArticle?.hasAttribute("data-quiet-orchestrator-table")).toBe(true);
    const row = tableArticle?.firstElementChild as HTMLElement;
    expect(row.className).toContain("justify-center");
    const sized = row.firstElementChild as HTMLElement;
    expect(sized.style.width).toBe("max-content");
    expect(sized.style.maxWidth).toBe("var(--quiet-orchestrator-breakout, 100%)");
    expect(sized.className).toContain("mr-auto");
    table.unmount();
  });
});

describe("feedColumn", () => {
  it("stays on bb's column", () => {
    expect(feedColumn(1000, 116, 768)).toMatchObject({ left: 116, width: 768 });
    expect(feedColumn(2000, 616, 768)).toMatchObject({ left: 616, width: 768 });
  });

  it("lets a table bubble grow by the same amount on each side, inside the pane's gutters, up to 1100px", () => {
    expect(feedColumn(1000, 116, 768)).toEqual({ left: 116, width: 768, breakout: 968, prose: 626 });
    expect(feedColumn(2000, 616, 768).breakout).toBe(1100);
    // The nearer pane edge limits both sides.
    expect(feedColumn(1200, 100, 768).breakout).toBe(936);
  });

  it("never narrows a table bubble below the column", () => {
    expect(feedColumn(600, 0, 600)).toEqual({ left: 0, width: 600, breakout: 568, prose: 483 });
  });
});

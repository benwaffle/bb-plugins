// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MessageCard, PANE_ATTRIBUTE, PANE_CSS, QuietBar } from "./app.js";
import type { Feed, UserMessage, rpcContract } from "./contract.js";

afterEach(cleanup);

function Card({ message }: { message: UserMessage }) {
  const rpc = useRpc<typeof rpcContract>();
  return <MessageCard message={message} rpc={rpc} />;
}

const DECISION: UserMessage = { id: "qm_1", threadId: "thr_1", createdAt: 0, kind: "decision", text: "Which **branch**?", options: ["main", "release"], answer: null };

function feed(quiet: boolean): Feed {
  return { threadId: "thr_1", quiet, entries: [], truncated: false };
}

describe("MessageCard", () => {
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

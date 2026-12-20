// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { NoteCard } from "./app.js";
import type { Note, ThreadState } from "./contract.js";

const NOTE: Note = {
  id: "ysk_1",
  threadId: "thr_pay",
  projectId: "proj_shop",
  tag: "heads_up",
  text: "We added automatic retries to the payment call, but a retry could charge a customer twice.",
  topic: "payment retry double charge",
  status: "shown",
  createdAt: 1,
  explanation: null,
};

const EXPLANATION = "- **A timed-out payment can still go through.**\n- The usual fix is an idempotency key.";

function render(args: { note?: Note | null; text?: string } = {}) {
  let note: Note | null = args.note === undefined ? NOTE : args.note;
  const actions: unknown[] = [];
  const overrides: unknown[] = [];
  const view = renderSlot(
    { component: NoteCard },
    {},
    {
      composer: { scope: { kind: "thread", threadId: "thr_pay", projectId: "proj_shop", environmentId: null }, ...(args.text === undefined ? {} : { text: args.text }) },
      rpc: {
        get: (): ThreadState => ({ threadId: "thr_pay", enabled: true, checking: false, note, explaining: false }),
        learn: () => ({ ...NOTE, explanation: EXPLANATION }),
        act: (input: { noteId: string; action: string }) => {
          actions.push(input);
          const answered = { ...NOTE, status: input.action === "dismiss" ? "dismissed" : input.action === "known" ? "known" : "discussed" } as Note;
          note = null;
          return answered;
        },
        setOverride: (input: unknown) => {
          overrides.push(input);
          return { projects: {}, threads: {} };
        },
        overrides: () => ({ projects: {}, threads: {} }),
      } as never,
    },
  );
  return { view, actions, overrides };
}

describe("NoteCard", () => {
  afterEach(cleanup);

  it("shows the tag, the note, and the first three actions", async () => {
    const { view } = render();
    expect(await view.findByText("Heads up")).toBeTruthy();
    expect(view.getByText(NOTE.text)).toBeTruthy();
    for (const label of ["Learn more", "Knew this already", "Dismiss"]) expect(view.getByRole("button", { name: label })).toBeTruthy();
  });

  it("renders nothing without a note", async () => {
    const { view } = render({ note: null });
    await waitFor(() => expect(view.rpcCalls.length).toBeGreaterThan(0));
    expect(view.container.textContent).toBe("");
  });

  it("Learn more fetches the explainer and offers Understood, Chat in main session, and Dismiss", async () => {
    const { view } = render();
    fireEvent.click(await view.findByRole("button", { name: "Learn more" }));
    expect(await view.findByText(/timed-out payment can still go through/)).toBeTruthy();
    expect(view.rpcCalls.some((call) => call.method === "learn")).toBe(true);
    for (const label of ["Understood", "Chat in main session", "Dismiss"]) expect(view.getByRole("button", { name: label })).toBeTruthy();
  });

  it("Knew this already marks the topic known and closes the note", async () => {
    const { view, actions } = render();
    fireEvent.click(await view.findByRole("button", { name: "Knew this already" }));
    await waitFor(() => expect(actions).toEqual([{ noteId: "ysk_1", action: "known" }]));
    await waitFor(() => expect(view.queryByText(NOTE.text)).toBeNull());
    expect(view.queryByText("Dismissed.")).toBeNull();
  });

  it("Understood marks the topic known", async () => {
    const { view, actions } = render();
    fireEvent.click(await view.findByRole("button", { name: "Learn more" }));
    fireEvent.click(await view.findByRole("button", { name: "Understood" }));
    await waitFor(() => expect(actions).toEqual([{ noteId: "ysk_1", action: "known" }]));
  });

  it("Dismiss closes the note and offers to turn suggestions off for a while", async () => {
    const { view, actions, overrides } = render();
    fireEvent.click(await view.findByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(actions).toEqual([{ noteId: "ysk_1", action: "dismiss" }]));
    expect(await view.findByText("Dismissed.")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "this project" }));
    await waitFor(() => expect(overrides).toEqual([{ scope: "project", id: "proj_shop", enabled: false }]));
  });

  it("Chat in main session fills an empty draft with the quoted note and never sends", async () => {
    const { view, actions } = render();
    fireEvent.click(await view.findByRole("button", { name: "Learn more" }));
    fireEvent.click(await view.findByRole("button", { name: "Chat in main session" }));
    await waitFor(() => expect(actions).toEqual([{ noteId: "ysk_1", action: "discussed" }]));
    expect(view.composer.text).toBe(`Here is a note offered by a side agent:\n> ${NOTE.text}\n\n`);
    expect(view.composer.submits).toEqual([]);
    expect(view.composer.focusCount).toBe(1);
  });

  it("Chat in main session keeps text already in the draft", async () => {
    const { view } = render({ text: "my own words" });
    fireEvent.click(await view.findByRole("button", { name: "Learn more" }));
    fireEvent.click(await view.findByRole("button", { name: "Chat in main session" }));
    await waitFor(() => expect(view.composer.text).toContain("Here is a note offered by a side agent:"));
    expect(view.composer.text.startsWith("my own words")).toBe(true);
    expect(view.composer.submits).toEqual([]);
  });

  it("reloads when the server says the thread's note changed", async () => {
    const { view } = render({ note: null });
    await waitFor(() => expect(view.rpcCalls.length).toBeGreaterThan(0));
    const before = view.rpcCalls.length;
    await act(() => view.emitRealtime("changed", { threadId: "thr_other" }));
    expect(view.rpcCalls.length).toBe(before);
    await act(() => view.emitRealtime("changed", { threadId: "thr_pay" }));
    await waitFor(() => expect(view.rpcCalls.length).toBe(before + 1));
  });
});

import { describe, expect, it } from "vitest";
import { answerText } from "./channel.js";
import { toolParameters, type ToolInput } from "./contract.js";
import { deliveredText, parseToolInput } from "./messages.js";

const ID = { id: "qm_1", threadId: "thr_1", createdAt: 1_000 };

function parse(input: ToolInput) {
  return parseToolInput(toolParameters.parse(input), ID);
}

describe("parseToolInput", () => {
  it("defaults to a markdown message and trims it", () => {
    expect(parse({ text: "  **Done.** Merged #12.  " })).toEqual({ ok: true, message: { ...ID, kind: "markdown", text: "**Done.** Merged #12." } });
  });

  it("builds a decision with trimmed, distinct options and no answer yet", () => {
    const result = parse({ kind: "decision", text: "Ship now?", options: [" Yes ", "Wait a day"] });
    expect(result).toEqual({ ok: true, message: { ...ID, kind: "decision", text: "Ship now?", options: ["Yes", "Wait a day"], answer: null } });
  });

  it("refuses a decision with too few, too many, or repeated options", () => {
    expect(parse({ kind: "decision", text: "Ship?", options: ["Yes"] })).toMatchObject({ ok: false, error: expect.stringContaining("2-6 options") });
    expect(parse({ kind: "decision", text: "Ship?", options: ["a", "b", "c", "d", "e", "f", "g"] })).toMatchObject({ ok: false, error: expect.stringContaining("got 7") });
    expect(parse({ kind: "decision", text: "Ship?" })).toMatchObject({ ok: false, error: expect.stringContaining("got 0") });
    expect(parse({ kind: "decision", text: "Ship?", options: ["Yes", "yes"] })).toMatchObject({ ok: false, error: "decision options must be distinct." });
  });

  it("builds a status card with an info tone by default and per-item tones", () => {
    const result = parse({
      kind: "status",
      title: "Workers",
      text: "2 of 3 done",
      items: [{ label: "api", tone: "success" }, { label: "web", note: " waiting on CI " }],
    });
    expect(result).toEqual({
      ok: true,
      message: {
        ...ID,
        kind: "status",
        title: "Workers",
        text: "2 of 3 done",
        tone: "info",
        items: [
          { label: "api", tone: "success", note: null },
          { label: "web", tone: null, note: "waiting on CI" },
        ],
      },
    });
  });

  it("requires a status title and an html page", () => {
    expect(parse({ kind: "status", text: "x" })).toEqual({ ok: false, error: "status needs a title." });
    expect(parse({ kind: "html", text: "chart" })).toMatchObject({ ok: false, error: expect.stringContaining("needs the html field") });
  });

  it("keeps an html page with an optional title", () => {
    expect(parse({ kind: "html", text: "Sizes", html: "<svg></svg>" })).toEqual({ ok: true, message: { ...ID, kind: "html", text: "Sizes", title: null, html: "<svg></svg>" } });
  });

  it("names fields that do not belong to the kind, so the agent can retry", () => {
    expect(parse({ text: "hi", options: ["a", "b"] })).toEqual({ ok: false, error: 'options does not apply to kind "markdown"; leave it out.' });
    expect(parse({ kind: "decision", text: "?", options: ["a", "b"], html: "<p>", tone: "error" })).toEqual({
      ok: false,
      error: 'tone, html do not apply to kind "decision"; leave them out.',
    });
  });

  it("rejects an empty message", () => {
    expect(parse({ text: "   " })).toEqual({ ok: false, error: "text is empty." });
  });
});

describe("deliveredText", () => {
  it("tells the agent where a decision's answer arrives", () => {
    const result = parse({ kind: "decision", text: "Ship?", options: ["Yes", "No"] });
    if (!result.ok) throw new Error(result.error);
    expect(deliveredText(result.message)).toContain('starting with "Answer to"');
    const markdown = parse({ text: "hi" });
    if (!markdown.ok) throw new Error(markdown.error);
    expect(deliveredText(markdown.message)).toBe("Shown to the user as a message (qm_1).");
  });
});

describe("answerText", () => {
  it("quotes the question's first line and the picked option", () => {
    expect(answerText("\n**Which branch?**\nMore detail here.", "main")).toBe('Answer to "**Which branch?**": main');
  });

  it("shortens a long question", () => {
    const text = answerText("x".repeat(500), "ok");
    expect(text.length).toBeLessThan(220);
    expect(text).toContain("…");
  });
});

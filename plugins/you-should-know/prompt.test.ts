import { describe, expect, it } from "vitest";
import { CHECK_SYSTEM, NOTE_MAX_CHARS, checkPrompt, cleanExplanation, normalizeTopic, parseCheckReply } from "./prompt.js";

describe("parseCheckReply", () => {
  it("reads nothing-to-say as null", () => {
    expect(parseCheckReply('{"note": null}')).toBeNull();
  });

  it("reads a note, from a fence or with stray text around it", () => {
    const note = { tag: "heads_up", text: "A retry could charge a customer twice.", topic: "Payment retry: double charge!" };
    const expected = { tag: "heads_up", text: note.text, topic: "payment retry double charge" };
    expect(parseCheckReply(JSON.stringify({ note }))).toEqual(expected);
    expect(parseCheckReply("```json\n" + JSON.stringify({ note }) + "\n```")).toEqual(expected);
    expect(parseCheckReply(`Here you go: ${JSON.stringify({ note })}`)).toEqual(expected);
  });

  it("rejects replies that do not follow the format", () => {
    expect(() => parseCheckReply("I think you should know about retries")).toThrow();
    expect(() => parseCheckReply('{"suggestion": null}')).toThrow(/no note/);
    expect(() => parseCheckReply('{"note": {"tag": "fyi", "text": "x", "topic": "y"}}')).toThrow(/tag/);
  });

  it("cuts an overlong note at a word boundary instead of dropping it", () => {
    const text = `${"word ".repeat(80)}end.`;
    const parsed = parseCheckReply(JSON.stringify({ note: { tag: "heads_up", text, topic: "t" } }));
    expect(parsed?.text.length).toBeLessThanOrEqual(NOTE_MAX_CHARS);
    expect(parsed?.text.endsWith("word…")).toBe(true);
  });
});

describe("normalizeTopic", () => {
  it("lowercases and keeps only words", () => {
    expect(normalizeTopic("  Retry—Double CHARGE (payments) ")).toBe("retry double charge payments");
  });
});

describe("checkPrompt", () => {
  it("sends known topics and recent notes back, and quotes the transcript", () => {
    const prompt = checkPrompt({
      transcript: "USER: hi",
      knownTopics: ["payment retry double charge"],
      recentNotes: [{ topic: "secret in logs", text: "The token is logged." }],
    });
    expect(prompt).toContain("- payment retry double charge");
    expect(prompt).toContain("- secret in logs: The token is logged.");
    expect(prompt).toContain("<transcript>\nUSER: hi\n</transcript>");
  });

  it("asks for silence by default", () => {
    expect(CHECK_SYSTEM).toContain('{"note": null}');
    expect(CHECK_SYSTEM).toMatch(/Almost always the answer is no/);
  });
});

describe("cleanExplanation", () => {
  it("drops a preamble and normalizes bullets", () => {
    expect(cleanExplanation("Sure! Here's more:\n* **One** thing\n• Two")).toBe("- **One** thing\n- Two");
  });

  it("rejects an empty answer", () => {
    expect(() => cleanExplanation("   ")).toThrow();
  });
});

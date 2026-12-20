import { describe, expect, it } from "vitest";
import { FRAME_CSP, HEIGHT_MESSAGE, MAX_FRAME_HEIGHT, MIN_FRAME_HEIGHT, frameDocument, reportedHeight } from "./frame.js";

describe("frameDocument", () => {
  it("puts the no-network policy and opaque defaults before the page, so the page's CSS wins", () => {
    const doc = frameDocument("<!DOCTYPE html><html><body><p>hi</p></body></html>", "qm_1");
    expect(doc.startsWith("<!doctype html>")).toBe(true);
    expect(doc.match(/<!doctype/giu)).toHaveLength(1);
    expect(doc).toContain(`content="${FRAME_CSP}"`);
    expect(FRAME_CSP).toContain("default-src 'none'");
    expect(doc.indexOf("background:#ffffff")).toBeLessThan(doc.indexOf("<p>hi</p>"));
    expect(doc).toContain("prefers-color-scheme: dark");
  });

  it("reports height under the frame's own id", () => {
    const doc = frameDocument("<p>x</p>", "qm_abc");
    expect(doc).toContain(`id:"qm_abc"`);
    expect(doc).toContain(HEIGHT_MESSAGE);
  });
});

describe("reportedHeight", () => {
  it("accepts only this frame's height messages and clamps them", () => {
    expect(reportedHeight({ type: HEIGHT_MESSAGE, id: "a", height: 300.2 }, "a")).toBe(301);
    expect(reportedHeight({ type: HEIGHT_MESSAGE, id: "a", height: 5 }, "a")).toBe(MIN_FRAME_HEIGHT);
    expect(reportedHeight({ type: HEIGHT_MESSAGE, id: "a", height: 1e9 }, "a")).toBe(MAX_FRAME_HEIGHT);
    expect(reportedHeight({ type: HEIGHT_MESSAGE, id: "b", height: 300 }, "a")).toBeNull();
    expect(reportedHeight({ type: "other", id: "a", height: 300 }, "a")).toBeNull();
    expect(reportedHeight({ type: HEIGHT_MESSAGE, id: "a", height: Number.NaN }, "a")).toBeNull();
    expect(reportedHeight("300", "a")).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { regionBehind } from "./measure.js";

describe("regionBehind", () => {
  it("maps a strip through background-size: cover on a wider image", () => {
    // A 2000x1000 image covering a 1000x1000 layer is scaled to 2000x1000 and its sides are cropped by 500 px.
    const region = regionBehind({ left: 100, top: 200, width: 800, height: 100 }, { width: 1000, height: 1000 }, 2000, 1000);
    expect(region.left).toBeCloseTo(0.3, 6);
    expect(region.right).toBeCloseTo(0.7, 6);
    expect(region.top).toBeCloseTo(0.2, 6);
    expect(region.bottom).toBeCloseTo(0.3, 6);
  });

  it("maps a strip on a taller image", () => {
    // A 1000x2000 image covering a 1000x500 layer is cropped top and bottom by 750 px.
    const region = regionBehind({ left: 0, top: 0, width: 1000, height: 500 }, { width: 1000, height: 500 }, 1000, 2000);
    expect(region).toEqual({ left: 0, right: 1, top: 0.375, bottom: 0.625 });
  });

  it("clamps a strip that reaches past the image", () => {
    const region = regionBehind({ left: -50, top: -50, width: 2000, height: 2000 }, { width: 1000, height: 1000 }, 1000, 1000);
    expect(region).toEqual({ left: 0, right: 1, top: 0, bottom: 1 });
  });
});

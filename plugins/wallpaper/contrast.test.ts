import { describe, expect, it } from "vitest";
import {
  BLUR_FACTOR,
  BODY_CONTRAST,
  CONTRAST_MARGIN,
  SAFE_TREATMENT,
  SURFACE_FLOOR,
  blurredSamples,
  chooseTreatment,
  contrastRatio,
  luminance,
  worstContrast,
  type Palette,
  type Rgb,
} from "./contrast.js";

/** bb's default light and dark text over the composer surface, as sRGB. */
const LIGHT_THEME: Palette = { foreground: [0.2, 0.2, 0.2], muted: [0.33, 0.33, 0.33], surface: [0.96, 0.96, 0.96] };
const DARK_THEME: Palette = { foreground: [0.75, 0.75, 0.75], muted: [0.71, 0.71, 0.71], surface: [0.13, 0.13, 0.13] };
const THEMES = [
  ["light", LIGHT_THEME],
  ["dark", DARK_THEME],
] as const;

const WIDTH = 60;
const HEIGHT = 9;

function synthetic(pixel: (x: number, y: number) => Rgb): Uint8ClampedArray {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const [r, g, b] = pixel(x, y);
      data.set([r * 255, g * 255, b * 255, 255], (y * WIDTH + x) * 4);
    }
  }
  return data;
}

/** A deterministic 0-1 value per pixel. */
function hash(x: number, y: number): number {
  return Math.abs((Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1);
}

const images = {
  white: synthetic(() => [1, 1, 1]),
  black: synthetic(() => [0, 0, 0]),
  grey: synthetic(() => [0.5, 0.5, 0.5]),
  /** Snow on the left, dark rock on the right. */
  split: synthetic((x) => (x < WIDTH / 2 ? [0.95, 0.96, 1] : [0.1, 0.08, 0.06])),
  /** One-pixel black and white noise, as busy as an image gets. */
  noise: synthetic((x, y) => (hash(x, y) > 0.5 ? [1, 1, 1] : [0, 0, 0])),
};

const samples = (data: Uint8ClampedArray) => blurredSamples(data, WIDTH, HEIGHT);

describe("luminance and contrast", () => {
  it("matches the WCAG reference values", () => {
    expect(luminance([1, 1, 1])).toBeCloseTo(1, 6);
    expect(luminance([0, 0, 0])).toBe(0);
    expect(luminance([0.5, 0.5, 0.5])).toBeCloseTo(0.214, 3);
    expect(contrastRatio([1, 1, 1], [0, 0, 0])).toBeCloseTo(21, 6);
    // #777 on white is the classic 4.48:1 just-fails case.
    expect(contrastRatio([0x77 / 255, 0x77 / 255, 0x77 / 255], [1, 1, 1])).toBeCloseTo(4.48, 2);
  });
});

describe("blurredSamples", () => {
  it("averages BLUR_FACTOR blocks, as the tray's backdrop blur does", () => {
    const blurred = samples(images.grey);
    expect(blurred.width).toBe(Math.ceil(WIDTH / BLUR_FACTOR));
    expect(blurred.height).toBe(Math.ceil(HEIGHT / BLUR_FACTOR));
    expect(blurred.rgb[0]).toBeCloseTo(128 / 255, 5);
  });

  it("flattens one-pixel noise towards grey", () => {
    const { rgb } = samples(images.noise);
    expect(Math.max(...rgb)).toBeLessThan(1);
    expect(Math.min(...rgb)).toBeGreaterThan(0);
  });
});

describe("chooseTreatment", () => {
  for (const [label, theme] of THEMES) {
    it.each(Object.keys(images) as (keyof typeof images)[])(`reaches 4.5:1 over %s in the ${label} theme`, (name) => {
      const blurred = samples(images[name]);
      const treatment = chooseTreatment(blurred, theme, 0);
      expect(treatment.contrast).toBeGreaterThanOrEqual(BODY_CONTRAST + CONTRAST_MARGIN);
      expect(worstContrast(blurred, theme, treatment.alpha, 0)).toBe(treatment.contrast);
    });
  }

  it("never goes below the surface floor, even where the image needs nothing", () => {
    expect(chooseTreatment(samples(images.white), LIGHT_THEME, 0).alpha).toBe(SURFACE_FLOOR);
    expect(chooseTreatment(samples(images.black), DARK_THEME, 0).alpha).toBe(SURFACE_FLOOR);
  });

  it("returns the smallest passing opacity above the floor", () => {
    const blurred = samples(images.white);
    const { alpha } = chooseTreatment(blurred, DARK_THEME, 0);
    expect(alpha).toBeGreaterThan(SURFACE_FLOOR);
    expect(worstContrast(blurred, DARK_THEME, alpha - 0.01, 0)).toBeLessThan(BODY_CONTRAST + CONTRAST_MARGIN);
  });

  it("credits the user's dim", () => {
    const blurred = samples(images.white);
    expect(chooseTreatment(blurred, DARK_THEME, 50).alpha).toBeLessThan(chooseTreatment(blurred, DARK_THEME, 0).alpha);
  });

  it("starts from an opaque surface", () => {
    expect(SAFE_TREATMENT.alpha).toBe(1);
  });
});

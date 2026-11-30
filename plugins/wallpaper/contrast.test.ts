import { describe, expect, it } from "vitest";
import {
  BACKDROP_BLUR_PX,
  BODY_CONTRAST,
  BUSY_THRESHOLD,
  COARSE_FACTOR,
  DARK_TEXT,
  LARGE_CONTRAST,
  LIGHT_TEXT,
  SAFE_TREATMENT,
  SAMPLE_WIDTH,
  analyzeImage,
  chooseTreatment,
  contrastRatio,
  luminance,
  minimumScrim,
  over,
  worstContrast,
  type Palette,
  type Rgb,
} from "./contrast.js";

/** bb's default light and dark tokens, as sRGB. */
const LIGHT_THEME: Palette = { foreground: [0.2, 0.2, 0.2], muted: [0.33, 0.33, 0.33], scrim: [1, 1, 1] };
const DARK_THEME: Palette = { foreground: [0.75, 0.75, 0.75], muted: [0.71, 0.71, 0.71], scrim: [0.1, 0.1, 0.1] };

const WIDTH = SAMPLE_WIDTH;
const HEIGHT = 90;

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

const images = {
  white: synthetic(() => [1, 1, 1]),
  black: synthetic(() => [0, 0, 0]),
  grey: synthetic(() => [0.5, 0.5, 0.5]),
  /** A bright sky over dark ground, split at mid-height. */
  split: synthetic((_x, y) => (y < HEIGHT / 2 ? [0.85, 0.92, 1] : [0.08, 0.1, 0.06])),
  /** One-sample black and white noise, as busy as an image gets. */
  noise: synthetic((x, y) => (hash(x, y) > 0.5 ? [1, 1, 1] : [0, 0, 0])),
  /** One-sample grey noise, like foliage or gravel. */
  texture: synthetic((x, y) => {
    const v = hash(x, y);
    return [v, v, v];
  }),
};

/** A deterministic 0-1 value per sample. */
function hash(x: number, y: number): number {
  return Math.abs((Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1);
}

const analyse = (data: Uint8ClampedArray) => analyzeImage(data, WIDTH, HEIGHT);

/** The real worst body contrast of a treatment, over the fine samples with no blur credit. */
function achieved(data: Uint8ClampedArray, palette: Palette, alpha: number, blurred: boolean, dim = 0): number {
  const analysis = analyse(data);
  return worstContrast(blurred ? analysis.coarse : analysis.fine, palette, alpha, dim).body;
}

const paletteFor = (text: string, theme: Palette) => (text === "light" ? LIGHT_TEXT : text === "dark" ? DARK_TEXT : theme);

describe("luminance and contrast", () => {
  it("matches the WCAG reference values", () => {
    expect(luminance([1, 1, 1])).toBeCloseTo(1, 6);
    expect(luminance([0, 0, 0])).toBe(0);
    expect(luminance([0.5, 0.5, 0.5])).toBeCloseTo(0.2140, 3);
    expect(contrastRatio([1, 1, 1], [0, 0, 0])).toBeCloseTo(21, 6);
    expect(contrastRatio([0, 0, 0], [1, 1, 1])).toBeCloseTo(21, 6);
    // #777 on white is the classic 4.48:1 just-fails case.
    expect(contrastRatio([0x77 / 255, 0x77 / 255, 0x77 / 255], [1, 1, 1])).toBeCloseTo(4.48, 2);
    expect(contrastRatio([0.3, 0.6, 0.2], [0.3, 0.6, 0.2])).toBe(1);
  });

  it("blends in gamma-encoded sRGB like CSS alpha", () => {
    expect(over([1, 1, 1], 0.5, [0, 0, 0])).toEqual([0.5, 0.5, 0.5]);
    expect(over([1, 0, 0], 0, [0, 0, 1])).toEqual([0, 0, 1]);
    expect(over([1, 0, 0], 1, [0, 0, 1])).toEqual([1, 0, 0]);
  });

  it("keeps the WCAG targets", () => {
    expect(BODY_CONTRAST).toBe(4.5);
    expect(LARGE_CONTRAST).toBe(3);
  });
});

describe("analyzeImage", () => {
  it("measures flat images as calm", () => {
    for (const data of [images.white, images.black, images.grey]) expect(analyse(data).busyness).toBe(0);
    expect(analyse(images.white).meanLuminance).toBeCloseTo(1, 5);
    expect(analyse(images.black).meanLuminance).toBe(0);
  });

  it("measures noise as busy and the split as calm", () => {
    expect(analyse(images.noise).busyness).toBeGreaterThan(BUSY_THRESHOLD);
    expect(analyse(images.split).busyness).toBeLessThan(BUSY_THRESHOLD);
  });

  it("crops to the text region and averages coarse blocks", () => {
    const analysis = analyse(images.grey);
    expect(analysis.fine.width).toBe(Math.ceil(0.85 * WIDTH) - Math.floor(0.15 * WIDTH));
    expect(analysis.coarse.width).toBe(Math.ceil(analysis.fine.width / COARSE_FACTOR));
    expect(analysis.coarse.rgb[0]).toBeCloseTo(128 / 255, 5);
  });
});

describe("minimumScrim", () => {
  it("needs no scrim when the theme already contrasts with the image", () => {
    expect(minimumScrim(analyse(images.white).fine, LIGHT_THEME, 0).alpha).toBe(0);
    expect(minimumScrim(analyse(images.black).fine, DARK_THEME, 0).alpha).toBe(0);
  });

  it("returns the smallest passing alpha, which the alpha below fails", () => {
    const { fine } = analyse(images.grey);
    const { alpha } = minimumScrim(fine, LIGHT_THEME, 0);
    expect(alpha).toBeGreaterThan(0);
    expect(worstContrast(fine, LIGHT_THEME, alpha, 0).body).toBeGreaterThanOrEqual(BODY_CONTRAST);
    expect(worstContrast(fine, LIGHT_THEME, alpha - 0.01, 0).score).toBeLessThan(1);
  });

  it("credits the user's dim", () => {
    const { fine } = analyse(images.white);
    expect(minimumScrim(fine, DARK_THEME, 0).alpha).toBeGreaterThan(minimumScrim(fine, DARK_THEME, 60).alpha);
  });
});

describe("chooseTreatment", () => {
  const cases = [
    ["white", "light theme", LIGHT_THEME],
    ["white", "dark theme", DARK_THEME],
    ["black", "light theme", LIGHT_THEME],
    ["black", "dark theme", DARK_THEME],
    ["grey", "light theme", LIGHT_THEME],
    ["grey", "dark theme", DARK_THEME],
    ["split", "light theme", LIGHT_THEME],
    ["split", "dark theme", DARK_THEME],
    ["noise", "light theme", LIGHT_THEME],
    ["noise", "dark theme", DARK_THEME],
    ["texture", "light theme", LIGHT_THEME],
    ["texture", "dark theme", DARK_THEME],
  ] as const;

  it.each(cases)("reaches 4.5:1 over %s in the %s", (name, _label, theme) => {
    const treatment = chooseTreatment({ analysis: analyse(images[name]), theme, dim: 0, blur: 0 });
    const palette = paletteFor(treatment.text, theme);
    expect(achieved(images[name], palette, treatment.scrimAlpha, treatment.backdropBlur > 0)).toBeGreaterThanOrEqual(BODY_CONTRAST);
    expect(treatment.contrast).toBeGreaterThanOrEqual(BODY_CONTRAST);
  });

  it("leaves matching images alone", () => {
    expect(chooseTreatment({ analysis: analyse(images.white), theme: LIGHT_THEME, dim: 0, blur: 0 })).toMatchObject({
      text: "theme",
      scrimAlpha: 0,
      backdropBlur: 0,
    });
    expect(chooseTreatment({ analysis: analyse(images.black), theme: DARK_THEME, dim: 0, blur: 0 })).toMatchObject({
      text: "theme",
      scrimAlpha: 0,
    });
  });

  it("swaps to the text colour that suits the image instead of a heavy scrim", () => {
    expect(chooseTreatment({ analysis: analyse(images.black), theme: LIGHT_THEME, dim: 0, blur: 0 })).toMatchObject({
      text: "light",
      scrimAlpha: 0,
    });
    expect(chooseTreatment({ analysis: analyse(images.white), theme: DARK_THEME, dim: 0, blur: 0 })).toMatchObject({
      text: "dark",
      scrimAlpha: 0,
    });
  });

  it("scrims a split image whichever text colour it picks", () => {
    const treatment = chooseTreatment({ analysis: analyse(images.split), theme: LIGHT_THEME, dim: 0, blur: 0 });
    expect(treatment.scrimAlpha).toBeGreaterThan(0.3);
    expect(treatment.backdropBlur).toBe(0);
  });

  it("blurs behind text on busy images and sizes the scrim for what the blur leaves", () => {
    for (const name of ["noise", "texture"] as const) {
      const analysis = analyse(images[name]);
      const treatment = chooseTreatment({ analysis, theme: LIGHT_THEME, dim: 0, blur: 0 });
      expect(treatment.backdropBlur).toBe(BACKDROP_BLUR_PX);
      expect(treatment.scrimAlpha).toBe(minimumScrim(analysis.coarse, paletteFor(treatment.text, LIGHT_THEME), 0).alpha);
    }
  });

  it("does not blur calm images", () => {
    for (const name of ["white", "black", "grey", "split"] as const) {
      expect(chooseTreatment({ analysis: analyse(images[name]), theme: DARK_THEME, dim: 0, blur: 0 }).backdropBlur).toBe(0);
    }
  });

  it("does not add a backdrop blur when the user's blur already smooths the image", () => {
    const treatment = chooseTreatment({ analysis: analyse(images.texture), theme: LIGHT_THEME, dim: 0, blur: 12 });
    expect(treatment.backdropBlur).toBe(0);
  });

  it("needs less scrim when the user dims a bright image under dark theme text", () => {
    const analysis = analyse(images.grey);
    const plain = chooseTreatment({ analysis, theme: DARK_THEME, dim: 0, blur: 0 });
    const dimmed = chooseTreatment({ analysis, theme: DARK_THEME, dim: 50, blur: 0 });
    expect(dimmed.scrimAlpha).toBeLessThan(plain.scrimAlpha);
  });

  it("starts from an opaque theme surface", () => {
    expect(SAFE_TREATMENT).toMatchObject({ text: "theme", scrimAlpha: 1, backdropBlur: 0 });
  });
});

/**
 * Picks how opaque the frosted tray behind the New thread text has to be for
 * the theme's text to meet WCAG contrast over the wallpaper. Everything here
 * is pure maths over sRGB samples; the app reads the samples from a small
 * canvas.
 */

/** sRGB with each channel in 0-1, as CSS writes it (gamma-encoded). */
export type Rgb = readonly [number, number, number];

/** WCAG 2 minimum for body text. */
export const BODY_CONTRAST = 4.5;
/** Added to the target so rounding in the browser's compositing never drops below it. */
export const CONTRAST_MARGIN = 0.25;

/**
 * Screen pixels per sample when the strip behind the text is drawn into the
 * canvas, and samples averaged per side into one blurred sample. 4 × 3 gives
 * 12 px blocks, which is what the tray's 16 px backdrop blur leaves of
 * detail: finer specks average out, larger patches stay.
 */
export const SAMPLE_PX = 4;
export const BLUR_FACTOR = 3;
/** `backdrop-filter` blur radius of the tray, in px. */
export const BACKDROP_BLUR_PX = 16;
/**
 * Lowest tray opacity. Below it the tray stops reading as part of the
 * composer and starts looking like tinted glass, even where the image would
 * allow less.
 */
export const SURFACE_FLOOR = 0.82;

function toLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

const LUT_SIZE = 4096;
const LINEAR_LUT = Float32Array.from({ length: LUT_SIZE + 1 }, (_, i) => toLinear(i / LUT_SIZE));

/** toLinear by table lookup with linear interpolation, for the per-sample loops. */
function fastLinear(channel: number): number {
  const x = Math.min(Math.max(channel, 0), 1) * LUT_SIZE;
  const i = Math.floor(x);
  if (i >= LUT_SIZE) return LINEAR_LUT[LUT_SIZE]!;
  const t = x - i;
  return LINEAR_LUT[i]! * (1 - t) + LINEAR_LUT[i + 1]! * t;
}

/** WCAG relative luminance. */
export function luminance([r, g, b]: Rgb): number {
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** WCAG contrast ratio of two relative luminances, 1-21. */
export function contrastOfLuminance(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  return contrastOfLuminance(luminance(a), luminance(b));
}

/** A grid of opaque sRGB samples, three floats per sample. */
export interface Samples {
  width: number;
  height: number;
  rgb: Float32Array;
}

/**
 * Averages RGBA canvas pixels in BLUR_FACTOR blocks: the strip as the tray's
 * backdrop blur shows it. Transparent pixels count as black, so callers draw
 * over an opaque base.
 */
export function blurredSamples(data: Uint8ClampedArray, width: number, height: number): Samples {
  const bw = Math.max(1, Math.ceil(width / BLUR_FACTOR));
  const bh = Math.max(1, Math.ceil(height / BLUR_FACTOR));
  const rgb = new Float32Array(bw * bh * 3);
  const counts = new Uint16Array(bw * bh);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const cell = Math.floor(y / BLUR_FACTOR) * bw + Math.floor(x / BLUR_FACTOR);
      const src = (y * width + x) * 4;
      rgb[cell * 3] = rgb[cell * 3]! + data[src]! / 255;
      rgb[cell * 3 + 1] = rgb[cell * 3 + 1]! + data[src + 1]! / 255;
      rgb[cell * 3 + 2] = rgb[cell * 3 + 2]! + data[src + 2]! / 255;
      counts[cell] = counts[cell]! + 1;
    }
  }
  for (let cell = 0; cell < bw * bh; cell++) {
    const n = counts[cell]!;
    rgb[cell * 3] = rgb[cell * 3]! / n;
    rgb[cell * 3 + 1] = rgb[cell * 3 + 1]! / n;
    rgb[cell * 3 + 2] = rgb[cell * 3 + 2]! / n;
  }
  return { width: bw, height: bh, rgb };
}

/** The theme's text colours and the composer surface the tray is made of. */
export interface Palette {
  foreground: Rgb;
  muted: Rgb;
  surface: Rgb;
}

/**
 * Worst body contrast of the palette's foreground and muted text over every
 * sample, shaded by the user's dim and then the surface at `alpha`.
 */
export function worstContrast(samples: Samples, palette: Palette, alpha: number, dim: number): number {
  const text = [luminance(palette.foreground), luminance(palette.muted)];
  const keep = (1 - dim / 100) * (1 - alpha);
  const [sr, sg, sb] = palette.surface.map((channel) => channel * alpha) as [number, number, number];
  const { rgb } = samples;
  let worst = Number.POSITIVE_INFINITY;
  for (let i = 0; i < rgb.length; i += 3) {
    const background =
      0.2126 * fastLinear(sr + rgb[i]! * keep) +
      0.7152 * fastLinear(sg + rgb[i + 1]! * keep) +
      0.0722 * fastLinear(sb + rgb[i + 2]! * keep);
    for (const lum of text) worst = Math.min(worst, contrastOfLuminance(lum, background));
  }
  return worst;
}

export interface Treatment {
  /** Opacity of the tray surface, 0-1. */
  alpha: number;
  /** Worst body contrast the model predicts at that opacity. */
  contrast: number;
}

/** Shown until the strip is measured: an opaque surface, readable over anything. */
export const SAFE_TREATMENT: Treatment = { alpha: 1, contrast: Number.NaN };

/**
 * The smallest surface opacity, to 0.01 and at least SURFACE_FLOOR, at which
 * the text reaches BODY_CONTRAST plus the margin over every sample. It scans
 * upward rather than bisecting: contrast is not monotonic in opacity when a
 * sample lies on the far side of the text colour from the surface, so a
 * passing opacity does not prove every larger one passes.
 */
export function chooseTreatment(samples: Samples, palette: Palette, dim: number): Treatment {
  const target = BODY_CONTRAST + CONTRAST_MARGIN;
  const start = Math.round(SURFACE_FLOOR * 100);
  for (let percent = start; percent <= 100; percent++) {
    const contrast = worstContrast(samples, palette, percent / 100, dim);
    if (contrast >= target) return { alpha: percent / 100, contrast };
  }
  return { alpha: 1, contrast: worstContrast(samples, palette, 1, dim) };
}

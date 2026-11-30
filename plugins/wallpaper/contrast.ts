/**
 * Picks how much to shade the wallpaper behind the New thread page's text so
 * the text meets WCAG contrast over any image. Everything here is pure maths
 * over sRGB samples; the app reads the samples from a small canvas.
 */

/** sRGB with each channel in 0-1, as CSS writes it (gamma-encoded). */
export type Rgb = readonly [number, number, number];

/** WCAG 2 minimum for body text. */
export const BODY_CONTRAST = 4.5;
/** WCAG 2 minimum for large text (24px, or 18.66px bold). */
export const LARGE_CONTRAST = 3;
/** Added to every target so rounding in the browser's compositing never drops below it. */
export const CONTRAST_MARGIN = 0.25;

/** Width of the canvas the image is drawn into before sampling. */
export const SAMPLE_WIDTH = 160;
/** Fine samples averaged per side into one coarse sample, which models a backdrop blur. */
export const COARSE_FACTOR = 3;
/** `backdrop-filter` radius used when blurring behind the text pays off. */
export const BACKDROP_BLUR_PX = 16;
/**
 * Mean luma deviation from the local average above which an image counts as
 * busy. A busy image has detail finer than one sample, which the fine samples
 * average away, so it always gets the backdrop blur: the coarse samples model
 * what is left after it, and that is a measurement the scrim can rely on.
 */
export const BUSY_THRESHOLD = 0.035;
/** Scrim alpha the inverted text colours have to save before they replace the theme's. */
const INVERT_SAVING = 0.15;
/** User blur at or above which the image is already smoothed like the coarse samples. */
const USER_BLUR_SMOOTH_PX = 12;

/**
 * The part of the image, as fractions of its width and height, that can sit
 * behind the New thread text: the centred column with the composer footer and
 * homepage sections. `background-size: cover` crops around the centre, so
 * this band is visible at every pane shape. It is generous on purpose: an
 * over-wide band only makes the scrim a little stronger than needed.
 */
export const TEXT_REGION = { left: 0.15, right: 0.85, top: 0.05, bottom: 0.95 } as const;

export type Region = { left: number; right: number; top: number; bottom: number };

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

/** WCAG contrast ratio of two relative luminances, 1 to 21. */
export function contrastOfLuminance(a: number, b: number): number {
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  return contrastOfLuminance(luminance(a), luminance(b));
}

/** `top` at `alpha` over an opaque `bottom`, blended in gamma-encoded sRGB as browsers do. */
export function over(top: Rgb, alpha: number, bottom: Rgb): Rgb {
  return [
    top[0] * alpha + bottom[0] * (1 - alpha),
    top[1] * alpha + bottom[1] * (1 - alpha),
    top[2] * alpha + bottom[2] * (1 - alpha),
  ];
}

/** A grid of opaque sRGB samples, three floats per sample. */
export interface Samples {
  width: number;
  height: number;
  rgb: Float32Array;
}

export interface ImageAnalysis {
  /** The text region at canvas resolution. */
  fine: Samples;
  /** The text region averaged in COARSE_FACTOR blocks: what a backdrop blur leaves. */
  coarse: Samples;
  /** Mean absolute luma difference between each fine sample and its block average, 0-1. */
  busyness: number;
  /** Mean relative luminance of the text region. */
  meanLuminance: number;
}

function luma(rgb: Float32Array, i: number): number {
  return 0.2126 * rgb[i]! + 0.7152 * rgb[i + 1]! + 0.0722 * rgb[i + 2]!;
}

/**
 * Crops `region` out of RGBA canvas pixels and builds fine and coarse
 * samples. Transparent pixels are treated as black, which is what the
 * pane's own background would not be, so callers draw opaque images.
 */
export function analyzeImage(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  region: Region = TEXT_REGION,
): ImageAnalysis {
  const x0 = Math.floor(region.left * width);
  const x1 = Math.max(x0 + 1, Math.ceil(region.right * width));
  const y0 = Math.floor(region.top * height);
  const y1 = Math.max(y0 + 1, Math.ceil(region.bottom * height));
  const fw = Math.min(x1, width) - x0;
  const fh = Math.min(y1, height) - y0;
  const fine = new Float32Array(fw * fh * 3);
  let total = 0;
  for (let y = 0; y < fh; y++) {
    for (let x = 0; x < fw; x++) {
      const src = ((y + y0) * width + (x + x0)) * 4;
      const dst = (y * fw + x) * 3;
      fine[dst] = data[src]! / 255;
      fine[dst + 1] = data[src + 1]! / 255;
      fine[dst + 2] = data[src + 2]! / 255;
      total += luminance([fine[dst]!, fine[dst + 1]!, fine[dst + 2]!]);
    }
  }

  const cw = Math.max(1, Math.ceil(fw / COARSE_FACTOR));
  const ch = Math.max(1, Math.ceil(fh / COARSE_FACTOR));
  const coarse = new Float32Array(cw * ch * 3);
  const counts = new Uint16Array(cw * ch);
  for (let y = 0; y < fh; y++) {
    for (let x = 0; x < fw; x++) {
      const cell = Math.floor(y / COARSE_FACTOR) * cw + Math.floor(x / COARSE_FACTOR);
      const src = (y * fw + x) * 3;
      coarse[cell * 3] = coarse[cell * 3]! + fine[src]!;
      coarse[cell * 3 + 1] = coarse[cell * 3 + 1]! + fine[src + 1]!;
      coarse[cell * 3 + 2] = coarse[cell * 3 + 2]! + fine[src + 2]!;
      counts[cell] = counts[cell]! + 1;
    }
  }
  for (let cell = 0; cell < cw * ch; cell++) {
    const n = counts[cell]!;
    coarse[cell * 3] = coarse[cell * 3]! / n;
    coarse[cell * 3 + 1] = coarse[cell * 3 + 1]! / n;
    coarse[cell * 3 + 2] = coarse[cell * 3 + 2]! / n;
  }

  let deviation = 0;
  for (let y = 0; y < fh; y++) {
    for (let x = 0; x < fw; x++) {
      const cell = Math.floor(y / COARSE_FACTOR) * cw + Math.floor(x / COARSE_FACTOR);
      deviation += Math.abs(luma(fine, (y * fw + x) * 3) - luma(coarse, cell * 3));
    }
  }

  const n = fw * fh;
  return {
    fine: { width: fw, height: fh, rgb: fine },
    coarse: { width: cw, height: ch, rgb: coarse },
    busyness: deviation / n,
    meanLuminance: total / n,
  };
}

/** Text colours and the scrim colour shaded behind them. */
export interface Palette {
  foreground: Rgb;
  muted: Rgb;
  scrim: Rgb;
}

/** Light text on a black scrim, used when the image is dark and the theme is light. */
export const LIGHT_TEXT: Palette = {
  foreground: [0.97, 0.97, 0.97],
  muted: [0.86, 0.86, 0.86],
  scrim: [0, 0, 0],
};

/** Dark text on a white scrim, used when the image is bright and the theme is dark. */
export const DARK_TEXT: Palette = {
  foreground: [0.12, 0.12, 0.12],
  muted: [0.3, 0.3, 0.3],
  scrim: [1, 1, 1],
};

export function isDarkPalette(palette: Palette): boolean {
  return luminance(palette.scrim) < 0.18;
}

/**
 * `theme` keeps the theme's text colours over a scrim of its background.
 * `light` and `dark` swap in LIGHT_TEXT or DARK_TEXT for an image that suits
 * the opposite of the theme.
 */
export type TextMode = "theme" | "light" | "dark";

export interface Treatment {
  text: TextMode;
  /** Opacity of the scrim behind each text block, 0-1. */
  scrimAlpha: number;
  /** `backdrop-filter: blur()` radius behind each text block, in px; 0 for none. */
  backdropBlur: number;
  /** Worst body-text contrast the model predicts over the text region. */
  contrast: number;
}

/** Shown until the image is measured: an opaque theme surface, readable over anything. */
export const SAFE_TREATMENT: Treatment = { text: "theme", scrimAlpha: 1, backdropBlur: 0, contrast: Number.NaN };

export interface Requirement {
  color: "foreground" | "muted";
  min: number;
}

/**
 * Picker labels and hints use the muted colour, section text and headings the
 * foreground. Every heading on the New thread page is body-sized, so the
 * foreground is held to the body target; LARGE_CONTRAST applies to callers
 * that pass large-text requirements.
 */
export const REQUIREMENTS: readonly Requirement[] = [
  { color: "muted", min: BODY_CONTRAST },
  { color: "foreground", min: BODY_CONTRAST },
];

/**
 * Worst contrast, relative to each requirement's target, of the palette's
 * text over every sample shaded by the user's dim and then the scrim.
 * Returns the smallest `achieved / target`, and the smallest body contrast.
 */
export function worstContrast(
  samples: Samples,
  palette: Palette,
  scrimAlpha: number,
  dim: number,
  requirements: readonly Requirement[] = REQUIREMENTS,
): { score: number; body: number } {
  const textLum = {
    foreground: luminance(palette.foreground),
    muted: luminance(palette.muted),
  };
  const keep = (1 - dim / 100) * (1 - scrimAlpha);
  const [sr, sg, sb] = palette.scrim.map((channel) => channel * scrimAlpha) as [number, number, number];
  const { rgb } = samples;
  let score = Number.POSITIVE_INFINITY;
  let body = Number.POSITIVE_INFINITY;
  for (let i = 0; i < rgb.length; i += 3) {
    const background =
      0.2126 * fastLinear(sr + rgb[i]! * keep) +
      0.7152 * fastLinear(sg + rgb[i + 1]! * keep) +
      0.0722 * fastLinear(sb + rgb[i + 2]! * keep);
    for (const requirement of requirements) {
      const ratio = contrastOfLuminance(textLum[requirement.color], background);
      score = Math.min(score, ratio / (requirement.min + CONTRAST_MARGIN));
      if (requirement.min === BODY_CONTRAST) body = Math.min(body, ratio);
    }
  }
  return { score, body };
}

/**
 * The smallest scrim alpha, to 0.01, at which every requirement holds over
 * every sample. It scans upward rather than bisecting: contrast is not
 * monotonic in alpha when a pixel lies on the far side of the text colour
 * from the scrim (dark text over a black patch, say), so a passing alpha does
 * not prove every larger one passes. The scan goes in steps of 0.05, then
 * walks back in 0.01 steps from the first pass; every returned alpha is one
 * that was checked.
 */
export function minimumScrim(
  samples: Samples,
  palette: Palette,
  dim: number,
  requirements: readonly Requirement[] = REQUIREMENTS,
): { alpha: number; body: number } {
  const check = (alpha: number) => worstContrast(samples, palette, alpha, dim, requirements);
  for (let coarse = 0; coarse <= 20; coarse++) {
    let best = check(coarse / 20);
    if (best.score < 1) continue;
    let alpha = coarse * 5;
    for (let fine = alpha - 1; fine > (coarse - 1) * 5 && fine >= 0; fine--) {
      const result = check(fine / 100);
      if (result.score < 1) break;
      best = result;
      alpha = fine;
    }
    return { alpha: alpha / 100, body: best.body };
  }
  return { alpha: 1, body: check(1).body };
}

function candidateFor(
  analysis: ImageAnalysis,
  text: TextMode,
  palette: Palette,
  dim: number,
  userBlur: number,
): Treatment {
  if (userBlur >= USER_BLUR_SMOOTH_PX) {
    const smoothed = minimumScrim(analysis.coarse, palette, dim);
    return { text, scrimAlpha: smoothed.alpha, backdropBlur: 0, contrast: smoothed.body };
  }
  if (analysis.busyness >= BUSY_THRESHOLD) {
    const blurred = minimumScrim(analysis.coarse, palette, dim);
    return { text, scrimAlpha: blurred.alpha, backdropBlur: BACKDROP_BLUR_PX, contrast: blurred.body };
  }
  const plain = minimumScrim(analysis.fine, palette, dim);
  return { text, scrimAlpha: plain.alpha, backdropBlur: 0, contrast: plain.body };
}

export interface TreatmentInput {
  analysis: ImageAnalysis;
  /** The active theme's text colours and background. */
  theme: Palette;
  /** The user's dim, percent. */
  dim: number;
  /** The user's blur, px. */
  blur: number;
}

/**
 * The least intrusive treatment that reaches the WCAG targets: the theme's
 * colours with the weakest scrim that works, unless the opposite text colour
 * needs a clearly weaker one. Busy images also get a backdrop blur.
 */
export function chooseTreatment({ analysis, theme, dim, blur }: TreatmentInput): Treatment {
  const themed = candidateFor(analysis, "theme", theme, dim, blur);
  const inverse: TextMode = isDarkPalette(theme) ? "dark" : "light";
  const inverted = candidateFor(analysis, inverse, inverse === "light" ? LIGHT_TEXT : DARK_TEXT, dim, blur);
  return inverted.scrimAlpha + INVERT_SAVING <= themed.scrimAlpha ? inverted : themed;
}

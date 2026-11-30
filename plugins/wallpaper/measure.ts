import { SAMPLE_WIDTH, analyzeImage, type ImageAnalysis, type Palette, type Rgb } from "./contrast.js";

/** Tall images are capped so a panorama on its side still samples cheaply. */
const MAX_SAMPLE_HEIGHT = 4 * SAMPLE_WIDTH;

/**
 * Draws a decoded image into a SAMPLE_WIDTH canvas and analyses its text
 * region. Drawing at that size averages the pixels the browser drops, so each
 * sample is the mean of a small block of the screen image. Returns null when
 * the canvas cannot be read.
 */
export function measureImage(image: HTMLImageElement): ImageAnalysis | null {
  const width = SAMPLE_WIDTH;
  const height = Math.max(1, Math.min(MAX_SAMPLE_HEIGHT, Math.round((image.naturalHeight / image.naturalWidth) * width)));
  if (!Number.isFinite(height)) return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (context === null) return null;
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  // An opaque base, so a transparent PNG is measured over what the pane shows.
  context.fillStyle = "#000";
  context.fillRect(0, 0, width, height);
  context.drawImage(image, 0, 0, width, height);
  try {
    return analyzeImage(context.getImageData(0, 0, width, height).data, width, height);
  } catch {
    return null;
  }
}

let colorContext: CanvasRenderingContext2D | null | undefined;

/** Any CSS colour as sRGB, by painting it into a 1x1 canvas. */
export function cssColorToRgb(color: string): Rgb | null {
  if (colorContext === undefined) {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    colorContext = canvas.getContext("2d", { willReadFrequently: true });
  }
  if (colorContext === null) return null;
  colorContext.clearRect(0, 0, 1, 1);
  colorContext.fillStyle = "#000";
  colorContext.fillStyle = color;
  colorContext.fillRect(0, 0, 1, 1);
  const [r, g, b] = colorContext.getImageData(0, 0, 1, 1).data;
  return [r! / 255, g! / 255, b! / 255];
}

/**
 * The active theme's foreground, muted foreground, and background, read off
 * a hidden probe inside `<body>` so theme classes on either `<html>` or
 * `<body>` apply.
 */
export function readThemePalette(): Palette | null {
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;";
  document.body.append(probe);
  const read = (token: string) => {
    probe.style.color = `var(${token})`;
    return cssColorToRgb(getComputedStyle(probe).color);
  };
  try {
    const foreground = read("--foreground");
    const muted = read("--muted-foreground");
    const scrim = read("--background");
    return foreground && muted && scrim ? { foreground, muted, scrim } : null;
  } finally {
    probe.remove();
  }
}

export function paletteKey(palette: Palette): string {
  return [palette.foreground, palette.muted, palette.scrim].map((rgb) => rgb.map((c) => Math.round(c * 255)).join(",")).join("|");
}

/**
 * Calls `onChange` when the theme may have changed: a class or style change
 * on `<html>` or `<body>`, a stylesheet added or removed in `<head>`, or the
 * OS colour scheme. Callers compare paletteKey before acting, since most of
 * these leave the colours as they were.
 */
export function watchTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  const options = { attributes: true, attributeFilter: ["class", "style", "data-theme"] };
  observer.observe(document.documentElement, options);
  observer.observe(document.body, options);
  observer.observe(document.head, { childList: true });
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  scheme.addEventListener("change", onChange);
  return () => {
    observer.disconnect();
    scheme.removeEventListener("change", onChange);
  };
}

import { SAMPLE_PX, blurredSamples, type Palette, type Rgb, type Samples } from "./contrast.js";
import { COMPOSER, HOME_PANEL, PICKERS, SECTIONS, RECENT, COLUMN } from "./css.js";

/** Part of an image as fractions of its width and height. */
export interface Region {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** The composer card's computed surface, which the tray copies. */
export interface ComposerSurface {
  background: string;
  border: string;
  radius: string;
  shadow: string;
}

/** Where the New thread text sits, and what the tray behind it is made of. */
export interface HomeLayout {
  /** The pickers and sections, relative to the wallpaper layer's top-left corner. */
  strip: { left: number; top: number; width: number; height: number };
  /** The wallpaper layer's size: the pane plus the blur overhang on every side. */
  layer: { width: number; height: number };
  surface: ComposerSurface;
  palette: Palette;
}

/** Layout offsets are rounded to this many px so sub-pixel jitter does not re-measure. */
const LAYOUT_STEP_PX = 4;

let colorContext: CanvasRenderingContext2D | null | undefined;

/** Any opaque CSS colour as sRGB, by painting it into a 1x1 canvas. */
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

/** The value of a colour token as the given element resolves it. */
function tokenColor(element: Element, token: string): string {
  const probe = document.createElement("span");
  probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;color:var(${token});`;
  element.append(probe);
  try {
    return getComputedStyle(probe).color;
  } finally {
    probe.remove();
  }
}

/** True for a computed colour with zero alpha: `rgba(…, 0)`, or `/ 0` in the space-separated syntaxes. */
const isTransparent = (color: string) => color === "transparent" || /^rgba\([^)]*,\s*0\)$|\/\s*0\)$/.test(color);

/**
 * Reads the New thread page's layout, or null when it is not showing. The
 * surface is the composer card's own background, border colour, and corner
 * radius, so the tray matches whatever theme or plugin styles the composer;
 * the `--background` and `--border` tokens stand in for any it leaves
 * transparent.
 */
export function readHomeLayout(overhang: number): HomeLayout | null {
  const pane = document.querySelector(HOME_PANEL);
  const pickers = document.querySelector(PICKERS);
  const composer = document.querySelector(COMPOSER);
  if (pane === null || pickers === null || composer === null) return null;
  const paneRect = pane.getBoundingClientRect();
  const blocks = [pickers, ...document.querySelectorAll(`${SECTIONS},${RECENT}`)].map((element) => element.getBoundingClientRect());
  const left = Math.min(...blocks.map((rect) => rect.left));
  const right = Math.max(...blocks.map((rect) => rect.right));
  const top = Math.min(...blocks.map((rect) => rect.top));
  const bottom = Math.max(...blocks.map((rect) => rect.bottom));
  const step = (value: number) => Math.round(value / LAYOUT_STEP_PX) * LAYOUT_STEP_PX;

  const style = getComputedStyle(composer);
  const background = isTransparent(style.backgroundColor) ? tokenColor(composer, "--background") : style.backgroundColor;
  const border = isTransparent(style.borderTopColor) ? tokenColor(composer, "--border") : style.borderTopColor;
  const foreground = cssColorToRgb(tokenColor(pickers, "--foreground"));
  const muted = cssColorToRgb(tokenColor(pickers, "--muted-foreground"));
  const surfaceRgb = cssColorToRgb(background);
  if (foreground === null || muted === null || surfaceRgb === null) return null;
  return {
    strip: {
      left: step(left - paneRect.left + overhang),
      top: step(top - paneRect.top + overhang),
      width: step(right - left),
      height: step(bottom - top),
    },
    layer: { width: step(paneRect.width + 2 * overhang), height: step(paneRect.height + 2 * overhang) },
    surface: { background, border, radius: style.borderTopLeftRadius, shadow: style.boxShadow },
    palette: { foreground, muted, surface: surfaceRgb },
  };
}

export function layoutKey(layout: HomeLayout): string {
  const { strip, layer, surface, palette } = layout;
  const rgb = (color: Rgb) => color.map((channel) => Math.round(channel * 255)).join(",");
  return [
    strip.left, strip.top, strip.width, strip.height, layer.width, layer.height,
    surface.background, surface.border, surface.radius, surface.shadow,
    rgb(palette.foreground), rgb(palette.muted),
  ].join("|");
}

/**
 * The part of an image behind `strip` when the image covers a layer of
 * `layer` size with `background-size: cover`, centred, clamped to the image.
 */
export function regionBehind(
  strip: HomeLayout["strip"],
  layer: HomeLayout["layer"],
  imageWidth: number,
  imageHeight: number,
): Region {
  const scale = Math.max(layer.width / imageWidth, layer.height / imageHeight);
  const width = imageWidth * scale;
  const height = imageHeight * scale;
  const left = (layer.width - width) / 2;
  const top = (layer.height - height) / 2;
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return {
    left: clamp((strip.left - left) / width),
    right: clamp((strip.left + strip.width - left) / width),
    top: clamp((strip.top - top) / height),
    bottom: clamp((strip.top + strip.height - top) / height),
  };
}

/**
 * Draws the part of a decoded image behind the strip into a canvas at one
 * sample per SAMPLE_PX screen pixels and returns it as the tray's backdrop
 * blur shows it. Returns null when the canvas cannot be read.
 */
export function measureStrip(image: HTMLImageElement, layout: HomeLayout): Samples | null {
  const region = regionBehind(layout.strip, layout.layer, image.naturalWidth, image.naturalHeight);
  const sx = region.left * image.naturalWidth;
  const sy = region.top * image.naturalHeight;
  const sw = (region.right - region.left) * image.naturalWidth;
  const sh = (region.bottom - region.top) * image.naturalHeight;
  if (!(sw > 0 && sh > 0)) return null;
  const width = Math.max(1, Math.round(layout.strip.width / SAMPLE_PX));
  const height = Math.max(1, Math.round(layout.strip.height / SAMPLE_PX));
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
  context.drawImage(image, sx, sy, sw, sh, 0, 0, width, height);
  try {
    return blurredSamples(context.getImageData(0, 0, width, height).data, width, height);
  } catch {
    return null;
  }
}

/**
 * Calls `onChange` when the New thread layout or theme may have changed: the
 * page's pickers mounting or unmounting, the pane or its column resizing
 * (the composer growing moves the pickers), a theme class or stylesheet
 * change, or the OS colour scheme. Calls are coalesced to one per frame;
 * callers compare layoutKey before acting. DOM changes elsewhere only cost a
 * querySelector.
 */
export function watchHome(onChange: () => void): () => void {
  let frame = 0;
  const schedule = () => {
    if (frame === 0)
      frame = requestAnimationFrame(() => {
        frame = 0;
        onChange();
      });
  };
  const resize = new ResizeObserver(schedule);
  let pickers: Element | null = null;
  const track = () => {
    const next = document.querySelector(PICKERS);
    if (next === pickers) return;
    pickers = next;
    resize.disconnect();
    for (const selector of [HOME_PANEL, COLUMN]) {
      const element = document.querySelector(selector);
      if (element !== null) resize.observe(element);
    }
    schedule();
  };
  const tree = new MutationObserver(track);
  tree.observe(document.body, { childList: true, subtree: true });
  const theme = new MutationObserver(schedule);
  const attributes = { attributes: true, attributeFilter: ["class", "style", "data-theme"] };
  theme.observe(document.documentElement, attributes);
  theme.observe(document.body, attributes);
  theme.observe(document.head, { childList: true });
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  scheme.addEventListener("change", schedule);
  track();
  return () => {
    cancelAnimationFrame(frame);
    resize.disconnect();
    tree.disconnect();
    theme.disconnect();
    scheme.removeEventListener("change", schedule);
  };
}

import { DARK_TEXT, LIGHT_TEXT, type Palette, type Rgb, type Treatment } from "./contrast.js";

/**
 * The panes that show the wallpaper: a thread's timeline and the New thread
 * screen. Both are react-resizable-panels `<Panel>`s with `overflow: clip`,
 * so a layer that overhangs them (for blur) is clipped to the pane.
 */
export const PANELS = ':is([id="thread-detail-timeline-panel"],[id="root-compose-main-panel"])';

/**
 * Matches a pane while bb frames it under the macOS title bar. bb marks that
 * state only with a Tailwind class that clips the pane's foreign children to
 * below the title bar; pseudo-elements are not children, so the wallpaper
 * applies the same clip itself.
 */
export const FRAMED = '[class*="clip-path:inset(var(--bb-window-title-bar-height)"]';

export const FADE_MS = 200;

/**
 * Text on the New thread page that sits straight on the wallpaper: the
 * project, environment, and permission pickers under the composer, plugin
 * homepage sections, and the recent threads list of the compact layout. The
 * composer itself is an opaque `bg-background` card and needs nothing.
 */
export const TEXT_BLOCKS = [
  '[id="root-compose-main-panel"] [data-new-thread-footer]',
  '[id="root-compose-main-panel"] [data-testid="plugin-homepage-sections"]',
  '[id="root-compose-main-panel"] [data-testid="root-compose-compact-scroll-content"] > :not([aria-hidden])',
] as const;

/** How far the scrim reaches past a text block; its outer half fades to nothing. */
export const SCRIM_REACH_PX = 16;

/**
 * bb paints an opaque background on the thread's scroll area and footer.
 * Clear those so the wallpaper shows beside the text column, and paint the
 * column, its footer, and wide Markdown tables with the theme background so
 * text stays on a solid surface.
 */
export const READING_SURFACE = `
[id="thread-detail-timeline-panel"] .thread-scrollbar:has(> div > .mx-auto){background-color:transparent;}
[id="thread-detail-timeline-panel"] .thread-scrollbar > div > .mx-auto{background-color:var(--background);box-shadow:0 0 0 1px var(--border);}
[id="thread-detail-timeline-panel"] [data-scroll-footer] > .bg-background:has(> .mx-auto){background-color:transparent;}
[id="thread-detail-timeline-panel"] [data-scroll-footer] > .bg-background > .mx-auto{background-color:var(--background);}
[id="thread-detail-timeline-panel"] [data-scroll-footer] > .bg-background:has(> .mx-auto) > [data-overflow-fade]{left:50%;right:auto;width:min(760px,100%);transform:translateX(-50%);}
[id="thread-detail-timeline-panel"] [data-markdown-preview] table,
[id="thread-detail-timeline-panel"] [data-markdown-preview] div:has(> table){background-color:var(--background);}
`;

/**
 * Two image slots, `::before` and `::after`, so a new image fades in over the
 * old one. `front` is the slot at full opacity.
 */
export interface LayerState {
  slots: readonly [string | null, string | null];
  front: 0 | 1;
}

export interface Appearance {
  /** Percent, 0-80. */
  dim: number;
  /** Pixels, 0-20. */
  blur: number;
}

/** How far a blurred layer overhangs the pane so its soft edges fall outside. */
export function blurOverhang(blur: number): number {
  return blur * 2;
}

function backgroundImage(url: string | null, dim: number): string {
  if (url === null) return "none";
  const image = `url(${JSON.stringify(url)})`;
  if (dim === 0) return image;
  const shade = `rgb(0 0 0 / ${dim / 100})`;
  return `linear-gradient(${shade},${shade}),${image}`;
}

/**
 * The whole wallpaper as one stylesheet. Layout, resizing, and image swaps
 * are left to the browser: nothing here depends on the pane's size.
 */
export function wallpaperCss(layers: LayerState, appearance: Appearance, contrast: Treatment | null = null): string {
  const { dim, blur } = appearance;
  const overhang = blurOverhang(blur);
  const layer = `${PANELS}::before,${PANELS}::after`;
  const framed = `${PANELS}${FRAMED}::before,${PANELS}${FRAMED}::after`;
  const slot = (index: 0 | 1, pseudo: "before" | "after") =>
    `${PANELS}::${pseudo}{background-image:${backgroundImage(layers.slots[index], dim)};opacity:${layers.front === index ? 1 : 0};}`;
  return [
    `${PANELS}{position:relative;isolation:isolate;}`,
    `${layer}{content:"";position:absolute;inset:${overhang === 0 ? "0" : `-${overhang}px`};z-index:-1;pointer-events:none;` +
      `background-position:center;background-size:cover;background-repeat:no-repeat;` +
      `${blur === 0 ? "" : `filter:blur(${blur}px);`}transition:opacity ${FADE_MS}ms ease;}`,
    `${framed}{clip-path:inset(calc(var(--bb-window-title-bar-height) + ${overhang}px) 0 0);}`,
    `@media (prefers-reduced-motion:reduce){${layer}{transition:none;}}`,
    slot(0, "before"),
    slot(1, "after"),
    READING_SURFACE,
    ...(contrast === null ? [] : [contrastCss(contrast)]),
  ].join("\n");
}

function rgb([r, g, b]: Rgb, alpha = 1): string {
  const channel = (value: number) => Math.round(value * 255);
  return `rgb(${channel(r)} ${channel(g)} ${channel(b)}${alpha === 1 ? "" : ` / ${alpha}`})`;
}

/** Local overrides that recolour bb's text, hover fills, and lines inside a block. */
function invertedTokens(palette: Palette, dark: boolean): string {
  const fill = dark ? "0 0 0" : "255 255 255";
  return (
    `--foreground:${rgb(palette.foreground)};--muted-foreground:${rgb(palette.muted)};` +
    `--accent-foreground:${rgb(palette.foreground)};--accent:rgb(${fill} / 0.08);` +
    `--border:rgb(${fill} / 0.2);color:var(--foreground);color-scheme:${dark ? "light" : "dark"};`
  );
}

/**
 * Keeps the New thread text readable over the wallpaper: a scrim behind each
 * text block whose edges fade out over SCRIM_REACH_PX, so the picture stays
 * visible around it, plus a backdrop blur and swapped text colours when the
 * treatment calls for them. The scrim is a pseudo-element, so nothing moves.
 * With reduced transparency the scrim is the opaque theme background and the
 * theme's own text colours stay.
 */
export function contrastCss(treatment: Treatment): string {
  const blocks = `:is(${TEXT_BLOCKS.join(",")})`;
  const reach = SCRIM_REACH_PX;
  const feather = `transparent,#000 ${reach}px,#000 calc(100% - ${reach}px),transparent`;
  const scrim =
    treatment.text === "theme"
      ? `color-mix(in srgb,var(--background) ${Math.round(treatment.scrimAlpha * 100)}%,transparent)`
      : rgb((treatment.text === "light" ? LIGHT_TEXT : DARK_TEXT).scrim, treatment.scrimAlpha);
  const blur = treatment.backdropBlur === 0 ? "none" : `blur(${treatment.backdropBlur}px)`;
  const lines = [
    `${blocks}{position:relative;isolation:isolate;}`,
    `${blocks}::before{content:"";position:absolute;inset:-${reach}px;z-index:-1;pointer-events:none;border-radius:${reach * 1.5}px;` +
      `background-color:${scrim};-webkit-backdrop-filter:${blur};backdrop-filter:${blur};` +
      `-webkit-mask-image:linear-gradient(to right,${feather}),linear-gradient(${feather});` +
      `mask-image:linear-gradient(to right,${feather}),linear-gradient(${feather});` +
      `-webkit-mask-composite:source-in;mask-composite:intersect;` +
      `transition:background-color ${FADE_MS}ms ease;}`,
    `@media (prefers-reduced-motion:reduce){${blocks}::before{transition:none;}}`,
    `@media (prefers-reduced-transparency:reduce){${blocks}::before{inset:-${reach / 2}px;border-radius:${reach}px;` +
      `background-color:var(--background);-webkit-backdrop-filter:none;backdrop-filter:none;-webkit-mask-image:none;mask-image:none;}}`,
  ];
  if (treatment.text !== "theme") {
    const palette = treatment.text === "light" ? LIGHT_TEXT : DARK_TEXT;
    lines.push(`@media not (prefers-reduced-transparency:reduce){${blocks}{${invertedTokens(palette, treatment.text === "dark")}}}`);
  }
  return lines.join("\n");
}

export const NO_LAYERS: LayerState = { slots: [null, null], front: 0 };

/**
 * Puts `url` in the hidden slot and brings that slot to the front, so the
 * opacity transition fades it in over the current image. `null` fades the
 * current image out. Showing the image already in front is a no-op.
 */
export function showImage(layers: LayerState, url: string | null): LayerState {
  if (layers.slots[layers.front] === url) return layers;
  const back: 0 | 1 = layers.front === 0 ? 1 : 0;
  const slots: [string | null, string | null] = [...layers.slots];
  slots[back] = url;
  return { slots, front: back };
}

/** Empties the hidden slot once its fade-out has finished. */
export function dropHidden(layers: LayerState): LayerState {
  const back: 0 | 1 = layers.front === 0 ? 1 : 0;
  if (layers.slots[back] === null) return layers;
  const slots: [string | null, string | null] = [...layers.slots];
  slots[back] = null;
  return { slots, front: layers.front };
}

export function isEmpty(layers: LayerState): boolean {
  return layers.slots[0] === null && layers.slots[1] === null;
}

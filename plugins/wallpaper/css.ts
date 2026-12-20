import { BACKDROP_BLUR_PX, type Treatment } from "./contrast.js";
import type { ComposerSurface } from "./measure.js";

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

export const HOME_PANEL = '[id="root-compose-main-panel"]';

/**
 * Text on the New thread page that sits straight on the wallpaper: the
 * project, environment, and permission pickers under the composer, each
 * plugin homepage section, and the recent threads list of the compact
 * layout. The composer itself is an opaque card.
 */
export const PICKERS = `${HOME_PANEL} [data-new-thread-footer]`;
export const SECTIONS = `${HOME_PANEL} [data-testid="plugin-homepage-sections"] > section`;
export const RECENT = `${HOME_PANEL} [data-testid="root-compose-compact-scroll-content"] > :not([aria-hidden])`;
/** The column that holds the composer, pickers, and homepage sections. */
export const COLUMN = `${HOME_PANEL} [data-testid="root-compose-compact-home"]`;
/** The composer card, whose surface the tray and section cards copy. */
export const COMPOSER = `${HOME_PANEL} form.group\\/promptbox`;

/**
 * An inline-vis page frame in a reply. It grows past the text column, and a
 * page that sets its own `html` background to transparent shows whatever is
 * behind the frame there.
 */
export const INLINE_PAGE = '[id="thread-detail-timeline-panel"] [data-inline-vis-frame]';

/**
 * bb paints an opaque background on the thread's scroll area and footer.
 * Clear those so the wallpaper shows beside the text column, and paint the
 * column, its footer, wide Markdown tables, and inline page frames with the
 * theme background so text stays on a solid surface. The frame's surface is
 * on the element around the iframe, so a page's own background paints over
 * it.
 */
export const READING_SURFACE = `
[id="thread-detail-timeline-panel"] .thread-scrollbar:has(> div > .mx-auto){background-color:transparent;}
[id="thread-detail-timeline-panel"] .thread-scrollbar > div > .mx-auto{background-color:var(--background);box-shadow:0 0 0 1px var(--border);}
[id="thread-detail-timeline-panel"] [data-scroll-footer] > .bg-background:has(> .mx-auto){background-color:transparent;}
[id="thread-detail-timeline-panel"] [data-scroll-footer] > .bg-background > .mx-auto{background-color:var(--background);}
[id="thread-detail-timeline-panel"] [data-scroll-footer] > .bg-background:has(> .mx-auto) > [data-overflow-fade]{left:50%;right:auto;width:min(760px,100%);transform:translateX(-50%);}
[id="thread-detail-timeline-panel"] [data-markdown-preview] table,
[id="thread-detail-timeline-panel"] [data-markdown-preview] div:has(> table){background-color:var(--background);}
${INLINE_PAGE}{background-color:var(--background);}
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
export function wallpaperCss(
  layers: LayerState,
  appearance: Appearance,
  contrast: { treatment: Treatment; surface: ComposerSurface } | null = null,
): string {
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
    ...(contrast === null ? [] : [contrastCss(contrast.treatment, contrast.surface)]),
  ].join("\n");
}

/** How far inside the composer's corner curve the tray's sides start. */
const TUCK_GAP_PX = 4;
/**
 * Space around the picker buttons inside the tray: below the composer, and
 * inside the tray's sides and bottom. It is the same on every side so the
 * outer buttons' bottom corners can be concentric with the tray's.
 */
const TRAY_PADDING_PX = 4;
/** Border width of the tray and cards. */
const BORDER_PX = 1;
/** The buttons, links, and button-role elements inside the tray. */
const CONTROL = ":is(button,[role=button],a[href])";

/**
 * Keeps the New thread text readable over the wallpaper with the composer's
 * own surface. The pickers sit in a frosted tray tucked under the composer:
 * its top reaches up behind the composer by the composer's corner radius, so
 * the two read as one object, and it is inset by that radius less
 * TUCK_GAP_PX so its sides start inside the composer's curve. The first
 * and last pickers round their outer bottom corner to the tray's inner radius
 * less the padding, so their hover, pressed, and focus shapes nest in the
 * tray's corners; their other corners keep the buttons' own radius. Homepage
 * sections and the compact layout's recent threads sit on frosted cards
 * with the same radius. Background, border, radius, and shadow are the
 * composer's computed values, so they follow the theme and anything that
 * restyles the composer. With reduced transparency the surface is opaque.
 */
export function contrastCss(treatment: Treatment, surface: ComposerSurface): string {
  const radius = surface.radius;
  const fill = `color-mix(in srgb,${surface.background} ${Math.round(treatment.alpha * 100)}%,transparent)`;
  const backdrop = `blur(${BACKDROP_BLUR_PX}px) saturate(1.4)`;
  const frosted =
    `background-color:${fill};-webkit-backdrop-filter:${backdrop};backdrop-filter:${backdrop};` +
    `border:${BORDER_PX}px solid ${surface.border};transition:background-color ${FADE_MS}ms ease;`;
  const cards = `${SECTIONS},${RECENT}`;
  const nestedRadius = `calc(${radius} - ${BORDER_PX + TRAY_PADDING_PX}px)`;
  const first = `${PICKERS} > :first-child > :first-child`;
  const last = `${PICKERS} > :last-child > :last-child`;
  return [
    `${COMPOSER}{z-index:1;}`,
    `${PICKERS}{position:relative;z-index:0;${frosted}border-top:none;border-radius:0 0 ${radius} ${radius};` +
      `margin:calc(-1 * ${radius}) calc(${radius} - ${TUCK_GAP_PX}px) 0;` +
      `padding:calc(${radius} + ${TRAY_PADDING_PX}px) ${TRAY_PADDING_PX}px ${TRAY_PADDING_PX}px;}`,
    `:is(${first},${first} > *)${CONTROL}{border-bottom-left-radius:${nestedRadius};}`,
    `:is(${last},${last} > *)${CONTROL}{border-bottom-right-radius:${nestedRadius};}`,
    `${cards}{${frosted}border-radius:${radius};box-shadow:${surface.shadow};padding:12px 14px;}`,
    `@media (prefers-reduced-motion:reduce){:is(${PICKERS},${cards}){transition:none;}}`,
    `@media (prefers-reduced-transparency:reduce){:is(${PICKERS},${cards}){background-color:${surface.background};` +
      `-webkit-backdrop-filter:none;backdrop-filter:none;}}`,
  ].join("\n");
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

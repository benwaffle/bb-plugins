import { describe, expect, it } from "vitest";
import { COMPOSER, INLINE_PAGE, NO_LAYERS, PANELS, PICKERS, RECENT, SECTIONS, contrastCss, dropHidden, isEmpty, showImage, wallpaperCss } from "./css.js";

const A = "/api/v1/plugins/wallpaper/http/image?v=aaaaaaaaaaaaaaaa";
const B = "/api/v1/plugins/wallpaper/http/image?v=bbbbbbbbbbbbbbbb";

describe("layer swaps", () => {
  it("fades a new image in over the current one", () => {
    const first = showImage(NO_LAYERS, A);
    expect(first).toEqual({ slots: [null, A], front: 1 });
    const second = showImage(first, B);
    expect(second).toEqual({ slots: [B, A], front: 0 });
    expect(dropHidden(second)).toEqual({ slots: [B, null], front: 0 });
  });

  it("keeps the same state when the image is already in front", () => {
    const layers = showImage(NO_LAYERS, A);
    expect(showImage(layers, A)).toBe(layers);
    expect(dropHidden(layers)).toBe(layers);
  });

  it("fades out to nothing", () => {
    const hidden = showImage(showImage(NO_LAYERS, A), null);
    expect(hidden).toEqual({ slots: [null, A], front: 0 });
    expect(isEmpty(hidden)).toBe(false);
    expect(isEmpty(dropHidden(hidden))).toBe(true);
  });
});

describe("wallpaperCss", () => {
  const layers = { slots: [A, B], front: 1 } as const;

  it("paints both slots with cover/center and only the front one opaque", () => {
    const css = wallpaperCss(layers, { dim: 0, blur: 0 });
    expect(css).toContain(`${PANELS}::before{background-image:url("${A}");opacity:0;}`);
    expect(css).toContain(`${PANELS}::after{background-image:url("${B}");opacity:1;}`);
    expect(css).toContain("background-size:cover");
    expect(css).toContain("background-position:center");
    expect(css).toContain("transition:opacity 200ms ease");
    expect(css).not.toContain("filter:");
    expect(css).not.toContain("backdrop-filter");
    expect(css).toContain("inset:0;");
  });

  it("dims with a shade over the image", () => {
    const css = wallpaperCss(layers, { dim: 35, blur: 0 });
    expect(css).toContain(`background-image:linear-gradient(rgb(0 0 0 / 0.35),rgb(0 0 0 / 0.35)),url("${B}")`);
  });

  it("blurs the layer once and overhangs the pane by twice the radius", () => {
    const css = wallpaperCss(layers, { dim: 0, blur: 8 });
    expect(css).toContain("filter:blur(8px);");
    expect(css).toContain("inset:-16px;");
    expect(css).toContain("clip-path:inset(calc(var(--bb-window-title-bar-height) + 16px) 0 0)");
  });

  it("writes an empty slot as no image", () => {
    const css = wallpaperCss({ slots: [A, null], front: 0 }, { dim: 20, blur: 0 });
    expect(css).toContain(`${PANELS}::after{background-image:none;opacity:0;}`);
  });

  it("puts inline page frames on the theme background, under the page", () => {
    const css = wallpaperCss(layers, { dim: 0, blur: 0 });
    expect(css).toContain(`${INLINE_PAGE}{background-color:var(--background);}`);
    // The surface goes on the frame's wrapper, not the iframe, so a page that
    // sets its own background still paints over it.
    expect(INLINE_PAGE).not.toContain("iframe");
  });
});

describe("contrastCss", () => {
  const layers = { slots: [A, null], front: 0 } as const;

  it("is absent unless a treatment is passed", () => {
    expect(wallpaperCss(layers, { dim: 0, blur: 0 })).not.toContain("data-new-thread-footer");
  });

  const surface = {
    background: "oklch(0.22 0 0)",
    border: "oklch(0.81 0 0 / 0.18)",
    radius: "14px",
    shadow: "rgb(0 0 0 / 0.18) 0px 1px 2px 0px",
  };
  const treatment = { alpha: 0.86, contrast: 6 };

  it("tucks the pickers into a frosted tray of the composer's surface", () => {
    const css = contrastCss(treatment, surface);
    expect(css).toContain(`${COMPOSER}{z-index:1;}`);
    expect(css).toContain(`${PICKERS}{position:relative;z-index:0;`);
    expect(css).toContain("background-color:color-mix(in srgb,oklch(0.22 0 0) 86%,transparent)");
    expect(css).toContain("backdrop-filter:blur(16px) saturate(1.4)");
    expect(css).toContain("border:1px solid oklch(0.81 0 0 / 0.18)");
    expect(css).toContain("border-top:none;border-radius:0 0 14px 14px");
    expect(css).toContain("margin:calc(-1 * 14px) calc(14px - 4px) 0");
    expect(css).toContain("padding:calc(14px + 4px) 4px 4px");
  });

  it("rounds the outer pickers' bottom corners concentric with the tray", () => {
    const css = contrastCss(treatment, surface);
    const first = `${PICKERS} > :first-child > :first-child`;
    const last = `${PICKERS} > :last-child > :last-child`;
    expect(css).toContain(
      `:is(${first},${first} > *):is(button,[role=button],a[href]){border-bottom-left-radius:calc(14px - 5px);}`,
    );
    expect(css).toContain(
      `:is(${last},${last} > *):is(button,[role=button],a[href]){border-bottom-right-radius:calc(14px - 5px);}`,
    );
  });

  it("puts sections and recent threads on cards with the composer's radius and shadow", () => {
    const css = contrastCss(treatment, surface);
    expect(css).toContain(`${SECTIONS},${RECENT}{`);
    expect(css).toContain("border-radius:14px;box-shadow:rgb(0 0 0 / 0.18) 0px 1px 2px 0px;");
  });

  it("falls back to the opaque composer surface with reduced transparency", () => {
    expect(contrastCss(treatment, surface)).toMatch(
      /@media \(prefers-reduced-transparency:reduce\)\{[^{]*\{background-color:oklch\(0\.22 0 0\);[^}]*backdrop-filter:none;\}\}/,
    );
  });

  it("is appended to the wallpaper stylesheet", () => {
    const css = wallpaperCss(layers, { dim: 0, blur: 0 }, { treatment, surface });
    expect(css).toContain("border-radius:0 0 14px 14px");
  });
});

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  definePluginApp,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { REALTIME_CHANNEL } from "./channel";
import type { WallpaperState, rpcContract } from "./contract";
import { SAFE_TREATMENT, chooseTreatment, type ImageAnalysis, type Palette, type Treatment } from "./contrast";
import { FADE_MS, NO_LAYERS, dropHidden, isEmpty, showImage, wallpaperCss } from "./css";
import { measureImage, paletteKey, readThemePalette, watchTheme } from "./measure";

/** Analyses by image URL; the URL carries the file's content hash. */
const analyses = new Map<string, ImageAnalysis | null>();
/** Treatments by image URL, dim, blur, and theme colours. */
const treatments = new Map<string, Treatment>();
const CACHE_LIMIT = 16;

function remember<T>(cache: Map<string, T>, key: string, value: T): T {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  return value;
}

/**
 * Resolves once the image is decoded, so swapping it in never shows a blank
 * frame, and measures it in the same step so its contrast treatment is ready
 * when it appears.
 */
async function preload(url: string | null): Promise<void> {
  if (url === null || analyses.has(url)) return;
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
  } catch {
    return;
  }
  remember(analyses, url, measureImage(image));
}

/** The active theme's palette, re-read whenever the theme may have changed. */
function useThemePalette(): Palette | null {
  const [palette, setPalette] = useState<Palette | null>(readThemePalette);
  useEffect(
    () =>
      watchTheme(() => {
        const next = readThemePalette();
        setPalette((previous) =>
          next !== null && previous !== null && paletteKey(next) === paletteKey(previous) ? previous : next,
        );
      }),
    [],
  );
  return palette;
}

/** The SAFE_TREATMENT until the image and theme are known, then the measured one. */
function treatmentFor(url: string | null, palette: Palette | null, dim: number, blur: number): Treatment {
  const analysis = url === null ? undefined : analyses.get(url);
  if (url === null || analysis == null || palette === null) return SAFE_TREATMENT;
  const key = `${url}|${dim}|${blur}|${paletteKey(palette)}`;
  return treatments.get(key) ?? remember(treatments, key, chooseTreatment({ analysis, theme: palette, dim, blur }));
}

function Wallpaper() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<WallpaperState | null>(null);
  const [layers, setLayers] = useState(NO_LAYERS);
  const connection = useRealtimeConnectionState();
  const palette = useThemePalette();

  const refresh = useCallback(() => {
    rpc
      .call("get", null)
      .then(setState)
      .catch((error: unknown) => console.warn("wallpaper: could not load the wallpaper", error));
  }, [rpc]);

  useEffect(refresh, [refresh]);
  useRealtime(REALTIME_CHANNEL, refresh);
  // Catch up on changes published while the realtime socket was down.
  useEffect(() => {
    if (connection === "connected") refresh();
  }, [connection, refresh]);

  const url = state?.enabled ? (state.image?.url ?? null) : null;
  useEffect(() => {
    let current = true;
    void preload(url).then(() => {
      if (current) setLayers((previous) => showImage(previous, url));
    });
    return () => {
      current = false;
    };
  }, [url]);

  useEffect(() => {
    if (dropHidden(layers) === layers) return;
    const timer = setTimeout(() => setLayers(dropHidden), FADE_MS + 50);
    return () => clearTimeout(timer);
  }, [layers]);

  const front = layers.slots[layers.front];
  const dim = state?.dim ?? 0;
  const blur = state?.blur ?? 0;
  const contrast = useMemo(
    () => (state?.autoContrast && front !== null ? treatmentFor(front, palette, dim, blur) : null),
    [state?.autoContrast, front, palette, dim, blur],
  );

  if (state === null || isEmpty(layers)) return null;
  return <style data-bb-wallpaper="">{wallpaperCss(layers, state, contrast)}</style>;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "wallpaper", component: Wallpaper });
});

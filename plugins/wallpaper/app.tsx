import { useCallback, useEffect, useMemo, useState } from "react";
import {
  definePluginApp,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { REALTIME_CHANNEL } from "./channel";
import type { WallpaperState, rpcContract } from "./contract";
import { SAFE_TREATMENT, chooseTreatment, type Treatment } from "./contrast";
import { FADE_MS, NO_LAYERS, blurOverhang, dropHidden, isEmpty, showImage, wallpaperCss } from "./css";
import { layoutKey, measureStrip, readHomeLayout, watchHome, type HomeLayout } from "./measure";

/** Decoded images by URL; the URL carries the file's content hash. */
const decoded = new Map<string, HTMLImageElement | null>();
/** Treatments by image URL, dim, and layout. */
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
 * frame, and keeps the decoded image for measuring.
 */
async function preload(url: string | null): Promise<void> {
  if (url === null || decoded.has(url)) return;
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
    remember(decoded, url, image);
  } catch {
    remember(decoded, url, null);
  }
}

/** The New thread page's layout while it is showing, re-read when it may have changed. */
function useHomeLayout(enabled: boolean, overhang: number): HomeLayout | null {
  const [layout, setLayout] = useState<HomeLayout | null>(null);
  useEffect(() => {
    if (!enabled) {
      setLayout(null);
      return;
    }
    const read = () => {
      const next = readHomeLayout(overhang);
      setLayout((previous) =>
        next !== null && previous !== null && layoutKey(next) === layoutKey(previous) ? previous : next,
      );
    };
    read();
    return watchHome(read);
  }, [enabled, overhang]);
  return layout;
}

/** The SAFE_TREATMENT until the strip behind the text is measured, then the measured one. */
function treatmentFor(url: string, layout: HomeLayout, dim: number): Treatment {
  const image = decoded.get(url);
  if (image == null) return SAFE_TREATMENT;
  const key = `${url}|${dim}|${layoutKey(layout)}`;
  const cached = treatments.get(key);
  if (cached !== undefined) return cached;
  const samples = measureStrip(image, layout);
  return remember(treatments, key, samples === null ? SAFE_TREATMENT : chooseTreatment(samples, layout.palette, dim));
}

function Wallpaper() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<WallpaperState | null>(null);
  const [layers, setLayers] = useState(NO_LAYERS);
  const connection = useRealtimeConnectionState();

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
  const autoContrast = (state?.autoContrast ?? false) && front !== null;
  const layout = useHomeLayout(autoContrast, blurOverhang(blur));
  const contrast = useMemo(
    () =>
      autoContrast && front !== null && layout !== null
        ? { treatment: treatmentFor(front, layout, dim), surface: layout.surface }
        : null,
    [autoContrast, front, layout, dim],
  );

  if (state === null || isEmpty(layers)) return null;
  return <style data-bb-wallpaper="">{wallpaperCss(layers, state, contrast)}</style>;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "wallpaper", component: Wallpaper });
});

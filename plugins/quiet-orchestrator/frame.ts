/**
 * The page an html message runs in: a sandboxed frame with no network, a solid
 * background and text colour for light and dark so it never sits transparent
 * on a wallpaper, and a script that reports its height to the parent.
 */

/** Blocks every network load; inline styles, scripts, and data: images still work. */
export const FRAME_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

export const FRAME_DEFAULT_CSS = [
  ":root{color-scheme:light dark}",
  "html{background:#ffffff;color:#1f2328}",
  "@media (prefers-color-scheme: dark){html{background:#1c1d21;color:#e6e7ea}}",
  "body{margin:0;padding:16px;font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}",
].join("\n");

/** The `postMessage` payload type the frame sends with its height. */
export const HEIGHT_MESSAGE = "quiet-orchestrator:height";

export const MIN_FRAME_HEIGHT = 48;
export const MAX_FRAME_HEIGHT = 1_200;

function heightScript(frameId: string): string {
  const id = JSON.stringify(frameId);
  const type = JSON.stringify(HEIGHT_MESSAGE);
  return `(function(){var last=0;function send(){var h=Math.ceil(document.documentElement.scrollHeight);if(h!==last){last=h;parent.postMessage({type:${type},id:${id},height:h},"*");}}new ResizeObserver(send).observe(document.documentElement);addEventListener("load",send);send();})();`;
}

/** The frame's `srcdoc`: the defaults first, so the page's own CSS overrides them. */
export function frameDocument(html: string, frameId: string): string {
  const body = html.replace(/^\s*<!doctype[^>]*>/iu, "");
  // `</script` inside the id cannot occur (ids are generated), but escape it anyway.
  const script = heightScript(frameId).replace(/<\/script/giu, "<\\/script");
  return [
    "<!doctype html>",
    `<meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">`,
    `<style>${FRAME_DEFAULT_CSS}</style>`,
    `<script>${script}</script>`,
    body,
  ].join("\n");
}

/** A height the frame reported, clamped; null for any other message. */
export function reportedHeight(data: unknown, frameId: string): number | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as { type?: unknown; id?: unknown; height?: unknown };
  if (message.type !== HEIGHT_MESSAGE || message.id !== frameId || typeof message.height !== "number" || !Number.isFinite(message.height)) return null;
  return Math.min(MAX_FRAME_HEIGHT, Math.max(MIN_FRAME_HEIGHT, Math.ceil(message.height)));
}

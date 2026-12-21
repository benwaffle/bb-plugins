/**
 * The full 3GPP 5G API docs: the manifest shape, the routes under the panel,
 * and the HTML document the sandboxed viewer iframe is given. The specs, the
 * viewer files, and the Scalar bundle live in `api-docs/` and reach the page
 * through the plugin's rpc methods (`docs-archive.ts` on the server).
 */

/** The 5G_APIs release `api-docs/specs.jsonl.br` is built from; a test holds it to the archive's manifest. */
export const API_DOCS_RELEASE = "REL-19";

/** One group of the index, an NF heading of the 5G_APIs README or "Other". */
export interface ApiDocsGroup {
  name: string;
  nf: string;
  order: number;
  popularity: number;
  other?: boolean;
}

/** One OpenAPI file of the 5G_APIs repository, bundled to one document. */
export interface ApiDocsSpec {
  /** The file name without `.yaml`, as `TS29502_Nsmf_PDUSession`. */
  name: string;
  label: string;
  title: string;
  ts: string;
  version: string;
  group: string;
  groupKey: number;
  order: number;
  popularity: number;
  operations: number;
  usedBy: number;
  file: string;
}

export interface ApiDocsManifest {
  /** The 5G_APIs branch the docs were built from, as `REL-19`. */
  release: string;
  commit: string;
  source: string;
  builtAt: string;
  viewer: { scalar: string };
  groups: ApiDocsGroup[];
  specs: ApiDocsSpec[];
}

/** The viewer files the page assembles into the iframe document. */
export interface ApiDocsShell {
  template: string;
  css: string;
  js: string;
}

/**
 * The iframe's sandbox: scripts run, but in an opaque origin, so the viewer
 * cannot read bb's cookies, storage, or APIs, open windows, submit forms, or
 * navigate the page around it.
 */
export const API_DOCS_SANDBOX = "allow-scripts";

/**
 * The iframe document's policy: inline scripts and styles only, data: images
 * and fonts, and no fetch, XHR, WebSocket, frame, worker, form, or remote
 * resource of any kind.
 */
export const API_DOCS_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "media-src 'none'",
  "manifest-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** Messages the viewer posts to the page, tagged with this source. */
export const API_DOCS_MESSAGE_SOURCE = "telecom-ref-api-docs";

export type ApiDocsMessage =
  | { type: "spec"; name: string }
  | { type: "index" }
  | { type: "url"; url: string }
  | { type: "anchor"; anchor: string };

/** A message from the viewer, or null for anything else. */
export function parseApiDocsMessage(data: unknown): ApiDocsMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as Record<string, unknown>;
  if (message.source !== API_DOCS_MESSAGE_SOURCE) return null;
  switch (message.type) {
    case "spec":
      return typeof message.name === "string" ? { type: "spec", name: message.name } : null;
    case "index":
      return { type: "index" };
    case "url":
      return typeof message.url === "string" && /^https?:\/\//i.test(message.url) ? { type: "url", url: message.url } : null;
    case "anchor":
      return typeof message.anchor === "string" ? { type: "anchor", anchor: message.anchor } : null;
    default:
      return null;
  }
}

export const API_DOCS_PREFIX = "api-docs";

/** The panel subPath of the index, one spec, or one anchor in a spec. */
export function apiDocsSubPath(spec?: string | null, anchor?: string | null): string {
  if (!spec) return API_DOCS_PREFIX;
  return anchor ? `${API_DOCS_PREFIX}/${spec}/${anchor}` : `${API_DOCS_PREFIX}/${spec}`;
}

/**
 * The viewer's anchor for an operation, as Scalar writes it and `anchorFor` in
 * api-docs/chrome.js builds it: `tag/<tag slug>/<METHOD><path>`.
 */
export function apiDocsAnchor(tag: string, method: string, path: string): string {
  const slug = tag.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  return `tag/${slug}/${method.toUpperCase()}${path}`;
}

/** The spec an SBI API's OpenAPI file is bundled as: `TS29502_Nsmf_PDUSession.yaml` is `TS29502_Nsmf_PDUSession`. */
export function apiDocsSpecName(file: string): string {
  return file.replace(/\.ya?ml$/i, "");
}

/** JSON that is safe inside a `<script type="application/json">`: `<` only occurs in strings, as `\u003c`. */
function scriptJson(json: string): string {
  return json.replace(/</g, "\\u003c");
}

/** Text that is safe inside a `<script>` or `<style>` element. */
function elementText(text: string, tag: "script" | "style"): string {
  const unsafe = tag === "script" ? /<\/script|<!--/i : /<\/style/i;
  if (unsafe.test(text)) throw new Error(`viewer ${tag} text cannot be embedded in HTML`);
  return text;
}

export interface ApiDocsView {
  manifest: ApiDocsManifest;
  dark: boolean;
  /** Null for the index. */
  spec: { name: string; doc: string; anchor: string | null } | null;
  /** The Scalar bundle; needed only with a spec. */
  scalar: string | null;
}

/** The complete iframe document for one view: policy, viewer, data, and Scalar inlined, so it loads nothing. */
export function apiDocsSrcdoc(shell: ApiDocsShell, view: ApiDocsView): string {
  const head = JSON.stringify({ release: view.manifest.release, manifest: view.manifest, dark: view.dark, spec: view.spec?.name ?? null, anchor: view.spec?.anchor ?? null });
  // The spec is already JSON text; it goes in as is rather than parsed and serialized again.
  const data = view.spec ? `${head.slice(0, -1)},"doc":${view.spec.doc}}` : head;
  const parts: Record<string, string> = {
    csp: API_DOCS_CSP,
    "chrome.css": elementText(shell.css, "style"),
    "chrome.js": elementText(shell.js, "script"),
    data: scriptJson(data),
    scalar: scriptJson(JSON.stringify(view.spec ? view.scalar : null)),
  };
  return shell.template.replace(/<!--@([\w.]+)-->/g, (marker, name: string) => {
    const part = parts[name];
    if (part === undefined) throw new Error(`viewer template has an unknown marker ${marker}`);
    return part;
  });
}

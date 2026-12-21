import { useEffect, useMemo, useRef, useState } from "react";
import { experimental_Icon as Icon, experimental_useCodeTheme, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { API_DOCS_SANDBOX, apiDocsSpecName, apiDocsSrcdoc, apiDocsSubPath, parseApiDocsMessage, type ApiDocsManifest, type ApiDocsShell } from "./api-docs";
import type { rpcContract } from "./contract";
import { PANEL_PATH } from "./format";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

/** Each piece is fetched once per window and shared by every docs view. */
const cache: { manifest?: Promise<ApiDocsManifest>; shell?: Promise<ApiDocsShell>; scalar?: Promise<string> } = {};

function once<T>(key: keyof typeof cache, load: () => Promise<T>): Promise<T> {
  const slot = cache as Record<string, Promise<unknown> | undefined>;
  const promise = (slot[key] ??= load().catch((error: unknown) => {
    slot[key] = undefined;
    throw error;
  }));
  return promise as Promise<T>;
}

function loadManifest(rpc: Rpc): Promise<ApiDocsManifest> {
  return once("manifest", () => rpc.call("docsManifest", {}));
}

/** The manifest once loaded; null while loading or when the docs fail to load. */
export function useApiDocsManifest(): ApiDocsManifest | null {
  const rpc = useRpc<typeof rpcContract>();
  const [manifest, setManifest] = useState<ApiDocsManifest | null>(null);
  useEffect(() => {
    let live = true;
    loadManifest(rpc).then(
      (value) => live && setManifest(value),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [rpc]);
  return manifest;
}

/** Whether the full docs have a spec for an SBI API's OpenAPI file. */
export function hasApiDocsSpec(manifest: ApiDocsManifest | null, file: string): boolean {
  const name = apiDocsSpecName(file);
  return manifest?.specs.some((spec) => spec.name === name) ?? false;
}

/** The action that opens the full docs at the index, or at one spec when given. */
export function OpenApiDocsButton({ spec, release, label = "Open full API docs" }: { spec?: string; release?: string | null; label?: string }) {
  const navigate = useBbNavigate();
  return (
    <button
      type="button"
      onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: apiDocsSubPath(spec) })}
      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition-[background-color,color] duration-150 hover:bg-foreground/[0.05] hover:text-foreground"
    >
      <Icon name="FileText" className="size-3.5" aria-hidden />
      {label}
      {release ? <span className="font-mono text-[11px]">{release}</span> : null}
    </button>
  );
}

type Loaded = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; srcdoc: string };

/**
 * The full 3GPP 5G API docs: Scalar, in an iframe sandboxed without
 * same-origin access and fed one self-contained document per view, so it
 * makes no requests and cannot reach bb. Links in it come back as messages:
 * a spec or the index navigates this panel, an http(s) link opens through
 * bb, and the anchor it scrolls to is kept in the panel route.
 */
export function ApiDocsPage({ spec, anchor }: { spec: string | null; anchor: string | null }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { mode } = experimental_useCodeTheme();
  const frame = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const [manifest, setManifest] = useState<ApiDocsManifest | null>(null);
  // The iframe starts at the route's anchor and then moves on its own; the route follows it without reloading the iframe.
  const startAnchor = useMemo(() => anchor, [spec]);

  useEffect(() => {
    let live = true;
    setLoaded({ status: "loading" });
    (async () => {
      const [docsManifest, shell] = await Promise.all([loadManifest(rpc), once("shell", () => rpc.call("docsShell", {}))]);
      if (live) setManifest(docsManifest);
      let view = null;
      let scalar = null;
      if (spec) {
        const [{ doc }, source] = await Promise.all([rpc.call("docsSpec", { name: spec }), once("scalar", () => rpc.call("docsScalar", {}).then((result) => result.source))]);
        if (doc === null) throw new Error(`No spec named “${spec}” in the ${docsManifest.release} docs.`);
        view = { name: spec, doc, anchor: startAnchor };
        scalar = source;
      }
      const srcdoc = apiDocsSrcdoc(shell, { manifest: docsManifest, dark: mode === "dark", spec: view, scalar });
      if (live) setLoaded({ status: "ready", srcdoc });
    })().catch((error: unknown) => {
      if (live) setLoaded({ status: "error", message: error instanceof Error ? error.message : String(error) });
    });
    return () => {
      live = false;
    };
  }, [rpc, spec, startAnchor, mode]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const message = parseApiDocsMessage(event.data);
      if (!message) return;
      switch (message.type) {
        case "spec":
          navigate.toPluginPanel(PANEL_PATH, { subPath: apiDocsSubPath(message.name) });
          return;
        case "index":
          navigate.toPluginPanel(PANEL_PATH, { subPath: apiDocsSubPath() });
          return;
        case "url":
          navigate.openUrl(message.url);
          return;
        case "anchor":
          if (spec) navigate.toPluginPanel(PANEL_PATH, { subPath: apiDocsSubPath(spec, message.anchor || null), replace: true });
          return;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [navigate, spec]);

  const entry = spec ? manifest?.specs.find((candidate) => candidate.name === spec) : null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2 md:px-6">
        <h1 className="text-sm font-semibold text-foreground">
          3GPP 5G APIs{manifest ? <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">{manifest.release}</span> : null}
        </h1>
        {spec ? (
          <button
            type="button"
            onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: apiDocsSubPath() })}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground"
          >
            <Icon name="ArrowLeft" className="size-3.5" aria-hidden />
            All specs
          </button>
        ) : null}
        {entry ? <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{entry.name}</span> : null}
        <p className="ml-auto text-xs text-muted-foreground">
          {manifest ? `Built from forge.3gpp.org 5G_APIs ${manifest.release} @ ${manifest.commit.slice(0, 8)}. ` : null}
          The rest of this reference, and telecom_ref_lookup, use Rel-18.
        </p>
      </div>
      <div className="relative min-h-0 flex-1">
        {loaded.status === "ready" ? (
          <iframe
            ref={frame}
            key={`${spec ?? ""}\n${mode}`}
            title={entry ? `${entry.title} API docs` : "3GPP 5G API docs"}
            sandbox={API_DOCS_SANDBOX}
            referrerPolicy="no-referrer"
            srcDoc={loaded.srcdoc}
            className="absolute inset-0 h-full w-full border-0"
          />
        ) : (
          <p className="p-6 text-sm text-muted-foreground">{loaded.status === "error" ? loaded.message : "Loading API docs…"}</p>
        )}
      </div>
    </div>
  );
}

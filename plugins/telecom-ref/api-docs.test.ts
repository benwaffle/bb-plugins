import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import {
  API_DOCS_CSP,
  API_DOCS_MESSAGE_SOURCE,
  API_DOCS_RELEASE,
  apiDocsSpecName,
  apiDocsSrcdoc,
  apiDocsSubPath,
  parseApiDocsMessage,
  type ApiDocsManifest,
  type ApiDocsShell,
} from "./api-docs";
import { bundledDataset } from "./dataset";
import { apiDocsDir, docsStore, parseArchive } from "./docs-archive";
import { parseSubPath } from "./links";
import plugin from "./server";

const docs = docsStore();

async function shell(): Promise<ApiDocsShell> {
  return docs.shell();
}

describe("the API docs archive", () => {
  it("holds every spec of the release the page labels", async () => {
    const manifest = await docs.manifest();
    expect(manifest.release).toBe(API_DOCS_RELEASE);
    expect(manifest.specs).toHaveLength(472);
    expect(manifest.commit).toMatch(/^[0-9a-f]{40}$/);
    const doc = JSON.parse((await docs.spec("TS29502_Nsmf_PDUSession")) ?? "null");
    expect(doc.info.title).toBe("Nsmf_PDUSession");
    expect(Object.keys(doc.paths)).toContain("/sm-contexts");
    expect(await docs.spec("../manifest")).toBeNull();
  });

  it("has a spec for every SBI API of the lookup data", async () => {
    const manifest = await docs.manifest();
    const names = new Set(manifest.specs.map((spec) => spec.name));
    const files = [...bundledDataset().byId.values()].flatMap((entity) => (entity.kind === "svc" ? entity.apis.map((api) => api.file) : []));
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter((file) => !names.has(apiDocsSpecName(file)))).toEqual([]);
  });

  it("rejects an archive whose spec count differs from its manifest", () => {
    const manifest = { specs: [{ name: "A" }, { name: "B" }] };
    expect(() => parseArchive(`${JSON.stringify(manifest)}\n{}\n`)).toThrow(/1 specs, its manifest 2/);
  });

  it("vendors the Scalar bundle THIRD_PARTY.txt names, with its license", async () => {
    const notice = await readFile(join(apiDocsDir(), "THIRD_PARTY.txt"), "utf8");
    const sha = /^scalar\.js\n(?:.*\n)*?\s+sha256: ([0-9a-f]{64})$/m.exec(notice)?.[1];
    expect(sha).toBeDefined();
    expect(createHash("sha256").update(await readFile(join(apiDocsDir(), "scalar.js"))).digest("hex")).toBe(sha);
    expect(notice).toContain("MIT License");
    expect(notice).toContain(`@scalar/api-reference@${(await docs.manifest()).viewer.scalar}`);
  });
});

describe("the docs rpc methods", () => {
  it("serve the manifest, a spec, the viewer, and Scalar", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "telecom-ref" });
    await plugin(bb);
    const manifest = (await harness.callRpc("docsManifest", {})) as ApiDocsManifest;
    expect(manifest.specs[0]).toMatchObject({ name: expect.any(String), file: expect.stringMatching(/\.json$/), groupKey: expect.any(Number) });
    expect(manifest.groups.at(-1)?.other).toBe(true);
    const { doc } = (await harness.callRpc("docsSpec", { name: "TS29510_Nnrf_NFDiscovery" })) as { doc: string };
    expect(JSON.parse(doc).openapi).toMatch(/^3\./);
    expect(await harness.callRpc("docsSpec", { name: "nope" })).toEqual({ doc: null });
    expect(((await harness.callRpc("docsShell", {})) as ApiDocsShell).template).toContain("<!--@data-->");
    expect(((await harness.callRpc("docsScalar", {})) as { source: string }).source.length).toBeGreaterThan(1_000_000);
  });
});

describe("apiDocsSrcdoc", () => {
  const manifest = { release: "REL-19", specs: [] } as unknown as ApiDocsManifest;

  it("inlines the policy, the viewer, and the data, and leaves no marker", async () => {
    const html = apiDocsSrcdoc(await shell(), { manifest, dark: true, spec: null, scalar: "ignored" });
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${API_DOCS_CSP}">`);
    expect(html).not.toMatch(/<!--@/);
    expect(html).toContain("window.G5 =");
    expect(html).toContain('<script id="g5-scalar" type="application/json">null</script>');
    expect(html).toContain('"dark":true');
  });

  it("keeps spec text and Scalar from closing their script elements", async () => {
    const doc = JSON.stringify({ info: { description: "</script><script>alert(1)</script> <!-- x" } });
    const scalar = "const s = `</script>`; // <!-- <script>";
    const html = apiDocsSrcdoc(await shell(), { manifest, dark: false, spec: { name: "TS1", doc, anchor: "tag/a/GET/b" }, scalar });
    expect(html.match(/<\/script/g)?.length).toBe((await shell()).template.match(/<\/script/g)?.length);
    const data = /<script id="g5-data" type="application\/json">(.*?)<\/script>/s.exec(html)?.[1] ?? "";
    expect(JSON.parse(data)).toMatchObject({ spec: "TS1", anchor: "tag/a/GET/b", doc: JSON.parse(doc) });
    const source = /<script id="g5-scalar" type="application\/json">(.*?)<\/script>/s.exec(html)?.[1] ?? "";
    expect(JSON.parse(source)).toBe(scalar);
  });

  it("forbids every network request in the iframe policy", () => {
    expect(API_DOCS_CSP).toMatch(/default-src 'none'/);
    expect(API_DOCS_CSP).toMatch(/connect-src 'none'/);
    expect(API_DOCS_CSP).not.toMatch(/https?:|\*|'self'/);
  });
});

describe("API docs routes and messages", () => {
  it("round-trips the index, a spec, and an anchor through the panel subPath", () => {
    expect(parseSubPath(apiDocsSubPath())).toEqual({ kind: "apidocs", spec: null, anchor: null });
    expect(parseSubPath(apiDocsSubPath("TS29502_Nsmf_PDUSession"))).toEqual({ kind: "apidocs", spec: "TS29502_Nsmf_PDUSession", anchor: null });
    expect(parseSubPath("api-docs/TS29502_Nsmf_PDUSession/tag/individual-sm-context/POST/sm-contexts/%7BsmContextRef%7D/modify")).toEqual({
      kind: "apidocs",
      spec: "TS29502_Nsmf_PDUSession",
      anchor: "tag/individual-sm-context/POST/sm-contexts/{smContextRef}/modify",
    });
  });

  it("accepts only the viewer's own messages and http(s) URLs", () => {
    expect(parseApiDocsMessage({ source: API_DOCS_MESSAGE_SOURCE, type: "spec", name: "TS1" })).toEqual({ type: "spec", name: "TS1" });
    expect(parseApiDocsMessage({ source: "other", type: "index" })).toBeNull();
    expect(parseApiDocsMessage({ source: API_DOCS_MESSAGE_SOURCE, type: "url", url: "javascript:alert(1)" })).toBeNull();
    expect(parseApiDocsMessage({ source: API_DOCS_MESSAGE_SOURCE, type: "url", url: "https://forge.3gpp.org/x" })).toEqual({ type: "url", url: "https://forge.3gpp.org/x" });
    expect(parseApiDocsMessage("index")).toBeNull();
  });
});

describe("the SBI lookup data and the API docs archive", () => {
  it("are read from the same 5G_APIs release and commit", async () => {
    const manifest = await docs.manifest();
    expect(bundledDataset().meta.sbi).toEqual({ repository: manifest.source, release: manifest.release, commit: manifest.commit });
  });

  it("describe every API with the same operations, operationIds, and version", async () => {
    const dataset = bundledDataset();
    const METHODS = ["get", "put", "post", "patch", "delete", "head", "options"];
    const checked = new Set<string>();
    for (const entity of dataset.byId.values()) {
      if (entity.kind !== "svc") continue;
      for (const api of entity.apis) {
        const doc = JSON.parse((await docs.spec(apiDocsSpecName(api.file))) ?? "null") as {
          info: { version: string };
          paths: Record<string, Record<string, { operationId?: string; tags?: string[] }>>;
        } | null;
        expect(doc, api.file).not.toBeNull();
        if (!doc) continue;
        expect(api.apiVersion, api.file).toBe(doc.info.version);
        const archive = Object.entries(doc.paths).flatMap(([path, item]) =>
          METHODS.filter((method) => item[method]).map((method) => `${method.toUpperCase()} ${path} ${item[method]!.operationId ?? ""} ${item[method]!.tags?.[0] ?? ""}`),
        );
        const lookup = api.operations.map((op) => `${op.method} ${op.path} ${op.operationId ?? ""} ${op.tag ?? ""}`);
        expect(lookup.sort(), api.file).toEqual(archive.sort());
        checked.add(api.file);
      }
    }
    expect(checked.size).toBe(122);
  });

  it("define each named schema in the file the archive bundles it from", async () => {
    const { schemas } = bundledDataset().components;
    const byFile = new Map<string, string[]>();
    for (const key of Object.keys(schemas)) {
      const [file, name] = key.split("#") as [string, string];
      if (/[/.[{~?]/.test(name)) continue;
      byFile.set(file, [...(byFile.get(file) ?? []), name]);
    }
    let checked = 0;
    for (const [file, names] of byFile) {
      const doc = JSON.parse((await docs.spec(apiDocsSpecName(file))) ?? "null") as { components?: { schemas?: Record<string, unknown> } } | null;
      expect(doc, file).not.toBeNull();
      const bundled = doc?.components?.schemas ?? {};
      expect(names.filter((name) => !(name in bundled)), file).toEqual([]);
      checked += names.length;
    }
    expect(checked).toBeGreaterThan(2000);
  });
});

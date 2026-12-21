import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliDecompress } from "node:zlib";
import type { ApiDocsManifest, ApiDocsShell } from "./api-docs";

const decompress = promisify(brotliDecompress);

/** The archive `tools/api-docs/build.sh` writes: the manifest's JSON on the first line, then each spec's JSON in manifest order. */
export const ARCHIVE_FILE = "specs.jsonl.br";

/**
 * The plugin's `api-docs/` directory. The server runs from `dist/server.js`
 * once built and from the plugin root in tests.
 */
export function apiDocsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(basename(here) === "dist" ? dirname(here) : here, "api-docs");
}

export interface DocsArchive {
  manifest: ApiDocsManifest;
  /** Each spec's bundled OpenAPI document as JSON text, by spec name. */
  specs: ReadonlyMap<string, string>;
}

export function parseArchive(text: string): DocsArchive {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const [head, ...docs] = lines;
  const manifest = JSON.parse(head ?? "null") as ApiDocsManifest | null;
  if (!manifest || !Array.isArray(manifest.specs)) throw new Error(`${ARCHIVE_FILE} has no manifest`);
  if (docs.length !== manifest.specs.length) throw new Error(`${ARCHIVE_FILE} has ${docs.length} specs, its manifest ${manifest.specs.length}`);
  return { manifest, specs: new Map(manifest.specs.map((spec, index) => [spec.name, docs[index]!])) };
}

/** Reads `api-docs/` once per process: the archive is decompressed on first use and kept in memory. */
export function docsStore(dir: string = apiDocsDir()) {
  let archive: Promise<DocsArchive> | null = null;
  let shell: Promise<ApiDocsShell> | null = null;
  let scalar: Promise<string> | null = null;
  const loadArchive = () => {
    archive ??= readFile(join(dir, ARCHIVE_FILE))
      .then((compressed) => decompress(compressed))
      .then((text) => parseArchive(text.toString("utf8")));
    archive.catch(() => {
      archive = null;
    });
    return archive;
  };
  return {
    manifest: async () => (await loadArchive()).manifest,
    spec: async (name: string) => (await loadArchive()).specs.get(name) ?? null,
    shell: () => {
      shell ??= Promise.all(["viewer.html", "chrome.css", "chrome.js"].map((file) => readFile(join(dir, file), "utf8"))).then(([template, css, js]) => ({
        template: template!,
        css: css!,
        js: js!,
      }));
      return shell;
    },
    scalar: () => {
      scalar ??= readFile(join(dir, "scalar.js"), "utf8");
      return scalar;
    },
  };
}

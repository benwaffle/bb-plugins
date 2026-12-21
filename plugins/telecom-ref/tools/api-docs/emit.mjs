// Writes the API docs data set the telecom-ref plugin ships in api-docs/:
//   <out>/specs.jsonl.br   brotli: the manifest JSON on the first line (release, forge
//                          commit, groups, per-spec metadata), then one bundled,
//                          minified OpenAPI document per line in manifest order
//   <out>/scalar.js        the Scalar standalone bundle the viewer runs
//   <out>/THIRD_PARTY.txt  bundled Scalar version, license, and sha256, and the specs' source
// Usage: node emit.mjs <src checkout> <bundled json dir> <out dir> <branch> <commit sha>
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const [src, jsonDir, out, branch, commit] = process.argv.slice(2);
const tools = path.dirname(fileURLToPath(import.meta.url));
const METHODS = ["get", "put", "post", "patch", "delete", "options", "head"];

fs.mkdirSync(out, { recursive: true });

const specs = {};
const docs = {};
for (const f of fs.readdirSync(jsonDir).filter((f) => f.endsWith(".json")).sort()) {
  const name = f.slice(0, -5);
  const doc = JSON.parse(fs.readFileSync(path.join(jsonDir, f), "utf8"));
  docs[name] = JSON.stringify(doc);
  const operations = Object.values(doc.paths ?? {}).reduce((n, item) => n + METHODS.filter((m) => item?.[m]).length, 0);
  specs[name] = {
    name,
    file: f,
    title: doc.info?.title ?? name,
    ts: name.match(/^TS(\d{5})/)?.[1]?.replace(/^(\d\d)(\d+)/, "$1.$2") ?? "",
    version: doc.info?.version ?? "",
    operations,
  };
}

// Group by NF using the README's "## NF" headings and "* Service" bullets.
// Headings can repeat (e.g. two NEF sections), so groups are keyed by position.
const groups = [];
const readme = fs.readFileSync(path.join(src, "README.md"), "utf8");
let cur = null, bullet = null;
for (const line of readme.split("\n")) {
  const h = line.match(/^## (.+)/);
  if (h) { cur = { name: h[1].trim(), items: [] }; groups.push(cur); continue; }
  const b = line.match(/^\* (.+)/);
  if (b) { bullet = b[1].trim(); continue; }
  const y = line.match(/yaml=([^)&]+)\.yaml/);
  if (y && cur && bullet && specs[y[1]] && !specs[y[1]].label) {
    specs[y[1]].label = bullet;
    cur.items.push(y[1]);
  }
}
const nonEmpty = groups.filter((g) => g.items.length);
const other = { name: "Other (common data types, shared definitions)", items: Object.keys(specs).filter((n) => !specs[n].label), other: true };
for (const n of other.items) specs[n].label = specs[n].title;
const allGroups = [...nonEmpty, other];
const nfOf = (g) => (g.other ? "Other" : g.name.replace(/\s*\(.*/, ""));

// Popularity proxy: the number of other spec files that $ref each spec.
for (const s of Object.values(specs)) s.usedBy = 0;
for (const f of fs.readdirSync(src).filter((f) => f.endsWith(".yaml"))) {
  const self = f.slice(0, -5);
  const text = fs.readFileSync(path.join(src, f), "utf8");
  for (const target of new Set([...text.matchAll(/(TS\w+?)\.yaml#/g)].map((m) => m[1]))) {
    if (target !== self && specs[target]) specs[target].usedBy++;
  }
}
// Core 5GC NFs, roughly in order of how central they are to a deployed 5G core.
const CORE = ["NRF", "AMF", "SMF", "UDM", "AUSF", "PCF", "UDR", "NSSF", "NEF", "CHF", "SMSF", "BSF",
  "NWDAF", "SCP", "SEPP N32 APIs", "UPF", "5G-EIR", "NSSAAF", "NSACF", "LMF", "GMLC", "UDSF", "HSS", "AF"];
const coreRank = (g) => {
  const i = CORE.indexOf(g.name.replace(/\s*\(.*/, ""));
  return i < 0 ? CORE.length : i;
};
allGroups.forEach((g, i) => {
  g.order = i;
  g.usedBy = g.items.reduce((n, x) => n + specs[x].usedBy, 0);
  g.items.forEach((n, j) => { specs[n].order = j; });
});
// Popular: core NFs in fixed order, then by references from other specs; "Other" last.
const ranked = [...nonEmpty].sort((a, b) => coreRank(a) - coreRank(b) || b.usedBy - a.usedBy || a.order - b.order);
[...ranked, other].forEach((g, i) => { g.popularity = i + 1; });
let rank = 0;
for (const g of [...ranked, other]) {
  for (const n of [...g.items].sort((a, b) => specs[b].usedBy - specs[a].usedBy || specs[a].order - specs[b].order)) {
    specs[n].popularity = ++rank;
  }
}

const scalarPkg = path.join(tools, "node_modules/@scalar/api-reference");
const scalarVersion = JSON.parse(fs.readFileSync(path.join(scalarPkg, "package.json"), "utf8")).version;
const manifest = {
  release: branch,
  commit,
  source: "https://forge.3gpp.org/rep/all/5G_APIs",
  builtAt: new Date().toISOString(),
  viewer: { scalar: scalarVersion },
  groups: allGroups.map((g) => ({
    name: g.name,
    nf: nfOf(g),
    order: g.order,
    popularity: g.popularity,
    ...(g.other ? { other: true } : {}),
  })),
  specs: allGroups.flatMap((g, gi) => g.items.map((n) => {
    const s = specs[n];
    return {
      name: s.name, label: s.label, title: s.title, ts: s.ts, version: s.version,
      group: nfOf(g), groupKey: gi, order: s.order, popularity: s.popularity,
      operations: s.operations, usedBy: s.usedBy, file: s.file,
    };
  })),
};
// A large window lets brotli reuse the common schemas that specs far apart in the archive repeat.
const archive = Buffer.from(`${[JSON.stringify(manifest), ...manifest.specs.map((s) => docs[s.name])].join("\n")}\n`);
fs.writeFileSync(path.join(out, "specs.jsonl.br"), zlib.brotliCompressSync(archive, {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: archive.length,
  },
}));

const scalarJs = path.join(scalarPkg, "dist/browser/standalone.js");
fs.copyFileSync(scalarJs, path.join(out, "scalar.js"));

const sha256 = crypto.createHash("sha256").update(fs.readFileSync(scalarJs)).digest("hex");
const license = fs.readFileSync(path.join(scalarPkg, "LICENSE"), "utf8").trim();
fs.writeFileSync(path.join(out, "THIRD_PARTY.txt"), `scalar.js
  package: @scalar/api-reference@${scalarVersion} (dist/browser/standalone.js)
  source: https://github.com/scalar/scalar
  license: ${JSON.parse(fs.readFileSync(path.join(scalarPkg, "package.json"), "utf8")).license}
  sha256: ${sha256}

${license}

specs.jsonl.br
  3GPP 5G Core OpenAPI files from ${manifest.source} (branch ${branch}, commit ${commit}),
  bundled with @redocly/cli. © 3GPP Organizational Partners (ARIB, ATIS, CCSA, ETSI, TSDSI, TTA, TTC). All rights reserved.
`);
console.log(`${manifest.specs.length} specs, scalar ${scalarVersion}`);

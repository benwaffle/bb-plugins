# Telecom reference

A searchable 3GPP reference inside bb: Release 18 Diameter applications,
commands, and AVPs, GTPv2-C, GTPv1-C, and GTPv1-U messages, IEs, cause
values, and extension headers, PFCP messages, IEs, and cause values, EPC,
CUPS, IMS, and 5GC reference points,
network functions, and protocols, 5GC SBI services with their Release 19
HTTP APIs, and the full 3GPP 5G API docs, all cross-linked. An AVP page links to the commands that carry it, the grouped
AVPs that contain it, its applications, their interfaces, and the network
functions at each end. Every entry cites the spec clause that defines it.

All data comes from public IANA, IETF, and 3GPP material. Descriptions are
summaries written for this reference, not specification text; the cited
clause stays the normative definition.

## Install

```sh
bb plugin install git:https://github.com/benwaffle/bb-plugins.git@main --plugin telecom-ref
```

From a local checkout:

```sh
bb plugin install path:. --plugin telecom-ref
```

## Use

- **Telecom reference** in the navigation opens the search page. Type an
  abbreviation (`ULR`), a name (`Subscription-Data`), a code (`316`,
  `AVP 1400`), an interface (`S6a`, `Sxb`), a network function (`HSS`), an SBI service
  (`Nsmf_PDUSession`) or its API (`nsmf-pdusession`), a protocol (`PFCP`, which also lists the interfaces
  that carry it), or a GTP message, IE, cause, or extension header
  (`Create Session Request`, `F-TEID`, `gtpv2 32`, `0x85`), or a PFCP
  message, IE, or cause (`Session Establishment Request`, `Create PDR`,
  `pfcp 50`, `pfcp cause 64`). Arrow keys
  move through the results and Enter opens one. Search runs in the page
  against a prebuilt index, so it needs no server round trip.
- The sidebar filters results by type and by interface and lists recently
  viewed entries.
- Each entry has its own page at `/plugins/telecom-ref/ref/<id>`, for example
  `/plugins/telecom-ref/ref/diam.avp/10415/1400`, so back and forward walk the
  cross-links. **Copy ref** copies a one-line citation.
- **Architecture diagrams** (the button on the search page, the sidebar, or
  the palette) draws the EPC (CUPS split or combined gateways, with PCC and
  untrusted non-3GPP access), the 5GC in service-based and reference point
  form, EPC/5GC interworking, the IMS, and roaming for each of them (EPC
  with 3GPP and non-3GPP access, 5GC service-based and as reference points,
  interworking, and IMS with the P-CSCF visited or home), each laid out
  after the 3GPP figure it cites. A line that crosses between the visited
  and home networks is labelled with its reference point and the role at
  each end, as `N27 - vNRF_hNRF`. Each family has one row of option buttons per choice
  that varies (roaming, access, gateways, view); control-plane lines are
  blue and dashed, user-plane lines orange and solid. Every box and interface line is a
  button: hovering or focusing one lights it and what it connects to, and
  picking one shows its entry beside the diagram. Ctrl or Cmd with the wheel
  zooms, a drag pans, and + - 0 work from the keyboard. Each entry's page
  lists the diagrams that draw it.
- The command palette (Mod+Shift+P) has **Telecom reference: search…**
  (default shortcut Mod+Alt+K) and **Telecom reference: look up selected
  text**.
- **5G API docs** (on the search page, the sidebar, and the palette) opens
  the full 3GPP 5G Core OpenAPI docs: all 472 specs
  of the 3GPP forge `5G_APIs` repository at release REL-19, grouped by
  network function, each one browsable in the [Scalar](https://github.com/scalar/scalar)
  API reference with a filterable table of its routes. A service page
  lists what the OpenAPI files do not say, its producer, consumers, and
  stage-2 operations, and links each of its APIs to its spec there and each
  mapped stage-2 operation to its operation. Each spec and operation has its own
  page, as `/plugins/telecom-ref/ref/api-docs/TS29502_Nsmf_PDUSession/tag/sm-contexts-collection/POST/sm-contexts`.
- Agents get the `telecom_ref_lookup` tool and the `bb telecom-ref` CLI; see
  [skills/telecom-ref/SKILL.md](skills/telecom-ref/SKILL.md).

## What is covered

| Kind | Source | Depth |
| --- | --- | --- |
| Diameter applications | IANA application IDs, TS 29.230 | All, with summaries for the in-scope applications |
| Diameter commands | IANA command codes, TS 29.230, RFC command tables | All; message formats (ABNF) where a Rel-18 spec or RFC prints one |
| Diameter AVPs | IANA AVP codes and RADIUS types (vendor 0), TS 29.230 (vendor 10415) | All, with type and flag rules where the defining spec's table gives them |
| Interfaces | Curated from TS 23.002, 23.401, 23.501, 23.228 | EPC, IMS, 5GC, and legacy 2G/3G reference points |
| Network functions | Curated from the same architecture specs | EPC, IMS, 5GC, and legacy nodes, with 4G to 5G succession |
| GTPv2-C | TS 29.274 V18.8.0, Sv messages TS 29.280 V18.0.0 | All message types with reply pairing, interfaces, and IE tables (presence, instance, grouped IEs); all IE types; all cause values; the header |
| GTPv1-C | TS 29.060 V18.0.0 | All GTP-C message types with IE tables; all IE types, cause values, and extension headers; the header |
| GTPv1-U | TS 29.281 V18.4.0 | All message types with IE tables, IE types, and extension headers; the header; UDP port 2152 and the interfaces of §1 |
| SBI service APIs | The OpenAPI files of the 3GPP forge repository `all/5G_APIs` at release REL-19, commit `e4979d6e1d0d181b5a97cc4732855128a1772e64`, the files the API docs show | 117 of 119 services: 122 APIs, 545 resources, 919 HTTP operations with operationId, summary, query, header, and path parameters (1,871), every declared response status (12,108) with its body and headers, request bodies, custom operations, and callbacks, plus 3,410 schemas from the same files with attributes, types, required, enums, and limits; 268 of 411 stage-2 operations mapped to a method and path |
| PFCP | TS 29.244 V18.10.0 | All message types (Table 7.3-1) with reply pairing, reference points, and IE tables (§7.4, §7.5: presence, applicability on Sxa, Sxb, Sxc, N4, N4mb, grouped IEs); all IE types (Table 8.1.2-1); all cause values (§8.2.1); the header (§7.2.2) |

Every AVP that the in-scope applications carry, directly or inside a grouped
AVP, has a summary: S6a/S6d and S13 (TS 29.272), Cx/Dx (TS 29.229), Sh
(TS 29.329), Gx (TS 29.212), Rx (TS 29.214), SLh (TS 29.173), SLg
(TS 29.172), the SMS applications S6c and SGd/Gdd (TS 29.338), the MTC
applications S6m/S6n and S6t (TS 29.336), Tsp (TS 29.368), T4 (TS 29.337),
and T6a/T6b (TS 29.128), and the Diameter base protocol (RFC 6733) with credit
control (RFC 8506). Every command of these applications has a summary too.
Other AVPs are stubs with code, vendor, type, flag rules, and spec reference.

TS 29.230 and TS 29.336 disagree on AVP codes 3176 and 3177; the reference
follows TS 29.230, the code registry, and notes the difference.

GTP values come from the spec tables themselves: message type tables, IE
type tables, cause tables, the extension header type figures, and every
"Information Elements in ..." table. GTPv2-C interfaces, senders, and
receivers follow the groups of TS 29.274 Table 6.1-1, which name a message's
ends end to end: Create Session Request reads SGSN/MME/TWAN/ePDG to PGW, and
the SGW that relays it is not named. TS 29.281 §1 also lists W1-U, N3mb, and N19mb, which this
reference has no interface entries for yet. Message IE tables give the IE
type, presence, and instance but not the condition text, and no IE has its
octet layout.

PFCP values come from TS 29.244 the same way: Table 7.3-1, Table 8.1.2-1,
Table 8.2.1-1, and every IE table of §7.4 and §7.5. A message's reference
points are the Applicability columns of Table 7.3-1; an IE row's are the
Appl. columns of its table. N4mb and the MB-UPF come from TS 23.247.
Condition text and IE octet layouts are not included.

SBI APIs come from the OpenAPI files of the 3GPP forge repository
`all/5G_APIs` at release REL-19, at the commit `api-docs/specs.jsonl.br` is
built from (`meta.sbi` records it), so the lookup data and the API docs page
describe the same files; `api-docs.test.ts` fails when the two disagree on an
API's operations, operationIds, tags, or version, or on where a schema is
defined. The stage-2 service operations, producers, and consumers are Rel-18
(TS 23.502 and the other stage-2 specs), as are the stage-3 clauses the
service and operation entries cite. What the OpenAPI files do not say is in
`data/curated/sbi.yaml`: which files implement each service, each API's
stage-3 clause and annex, which methods are custom operations, the
notifications a stage-3 spec lists but the files do not declare, and which
method and path each stage-2 operation uses. Those mappings were read from
the Rel-18 stage-3 specs: a stage-2 operation maps to a method and path only
where its stage-3 clause names the resource, the custom operation, the URI,
or the callback, and every one is still in the REL-19 files. The rest are
listed as not mapped rather than guessed, as are the operations REL-19 adds.
Most unmapped operations (99) are NEF northbound services, which TS 29.522
describes by procedure rather than operation by operation. Two services have
no API: Nnwdaf_MLModelInfo and Nnwdaf_MLModelTrainingInfo (no stage-3 spec).
Schemas are described from the OpenAPI files only: the stage-3 prose around
them is not included, and descriptions are the files' own first sentence.
The SBI protocol entry explains the HTTP/2 conventions, each with
the TS 29.500, TS 29.501, TS 29.510, TS 29.573, or TS 33.501 clause it
summarizes.

Known gaps: TS 32.299 ships as a Word 97 file whose AVP tables do not convert,
so its charging AVPs have types (from TS 29.230) but no flag rules. Some IETF
AVPs from RFCs without a flag table have no flag rules either.

## Rebuilding the data

The JSON under `data/` is generated and committed, so building the plugin
needs no network access. To regenerate it (macOS, for `textutil`):

```sh
npm run data            # uv run data/build.py
```

`uv run data/build.py --only pfcp` rebuilds only the PFCP entries on top of
the committed JSON. TS 29.244 is a .docx, so this works without `textutil`.

`uv run data/build.py --only sbi` rebuilds only the SBI service APIs, their
operation mappings, and the protocol entries on top of the committed JSON,
from the `5G_APIs` checkout `tools/api-docs/build.sh` leaves in
`tools/api-docs/.cache/` (`--forge` names another). It downloads nothing, and
stops when the checkout is not at the commit `api-docs/specs.jsonl.br` is
built from, so run `build.sh` first when moving to another release or
commit. The extraction is in `data/sbi.py`.

`data/build.py` downloads the IANA registries, the RFCs, and the Rel-18 spec
archives into `data/.cache/` (ignored by git), the GTP specs from the
3GPP archive's newest Rel-18 version, parses the spec tables and
ABNF, merges the curated YAML in `data/curated/`, computes the reverse
cross-links and the search index, writes `data/*.json`, and runs the dataset
validator in `dataset.test.ts`, which fails on any dangling cross-link.
`--offline` rebuilds from the cache.

## Full API docs

`api-docs/` holds what the docs page shows:

- `specs.jsonl.br`: every spec of the forge `5G_APIs` repository bundled to
  one OpenAPI document with `@redocly/cli`, behind a manifest (release, forge
  commit, groups, per-spec metadata), one JSON document per line, compressed
  with brotli (29 MB of JSON, 0.6 MB compressed). The plugin server
  decompresses it on first use and keeps it in memory.
- `viewer.html`, `chrome.js`, `chrome.css`: the viewer page, its index, the
  nav bar, and the routes table.
- `scalar.js`: `@scalar/api-reference` 1.89.0, `dist/browser/standalone.js`,
  unmodified; `THIRD_PARTY.txt` has its license and sha256, which
  `api-docs.test.ts` checks.

The committed archive is release REL-19 at forge commit
`e4979d6e1d0d181b5a97cc4732855128a1772e64`
(<https://forge.3gpp.org/rep/all/5G_APIs>).

The page asks the plugin server for these over the plugin's rpc methods and
writes one self-contained document per view into an iframe's `srcdoc`:
the viewer, Scalar, the manifest, and the spec, with nothing left to load.
The iframe is sandboxed with `allow-scripts` only, so Scalar runs in an
opaque origin with no access to bb's cookies, storage, or APIs, and the
document's Content-Security-Policy (`default-src 'none'`, inline scripts and
styles, `data:` images and fonts, `connect-src 'none'`) refuses every
network request. Links come back to the page as messages: a spec or the
index navigates the panel, an http(s) link opens in the browser through bb,
and the operation scrolled to is kept in the panel route.

To rebuild the archive from forge.3gpp.org (needs git, node, and network
access to forge.3gpp.org and the npm registry):

```sh
tools/api-docs/build.sh                  # REL-19 into api-docs/
tools/api-docs/build.sh --branch REL-20  # another 5G_APIs branch
```

It clones `5G_APIs` into `tools/api-docs/.cache/`, bundles each spec,
repairs the YAML defects some upstream files have (`normalize.mjs`), and
writes `specs.jsonl.br`, `scalar.js`, and `THIRD_PARTY.txt` (`emit.mjs`).
Another branch also needs `API_DOCS_RELEASE` in `api-docs.ts` updated. Then
`uv run data/build.py --only sbi` rebuilds the SBI lookup data from the same
checkout, so the two stay on one release and commit.

## Diagrams

Each diagram is a JSON file in `diagrams/` (format in `diagram-types.ts`):
boxes name dataset network functions (several for a combined node such as
SMF + PGW-C) at fixed positions, and lines name dataset interfaces. One
component, `diagram-canvas.tsx`, renders them all as SVG in the active bb
theme's colours. `diagrams.test.ts` fails when a diagram names an id the
dataset lacks, draws a line whose ends are not endpoints the dataset
records for that interface, or leaves out an interface a cited figure shows
without a reason; it also fails on overlapping boxes, labels that cover a
box, a label, or a line, and lines through boxes. `data/coverage.py` lists
what the diagrams draw in `data/COVERAGE.md`.

To look at them, `DIAGRAM_OUT=<dir> npm run diagrams:render` writes a light
and a dark PNG of every diagram with headless Chrome (`CHROME` overrides the
path) and the layout check's findings to `<dir>/layout.txt`;
`DIAGRAM_ONLY=epc,ims` limits it to some diagrams.

The curated files:

- `curated/apps.yaml`: application summaries, and which spec clauses print
  which application's command formats when the ABNF header leaves the
  application ID out.
- `curated/interfaces.yaml`, `curated/nfs.yaml`: interfaces and network
  functions.
- `curated/descriptions/*.yaml`: AVP and command summaries keyed by
  `vendor/code` and command code.
- `curated/aliases.yaml`: AVP names that spec ABNF spells differently from
  the registry.
- `curated/gtp.yaml`: GTP header layouts, IE names that message tables spell
  differently from the IE type table, and the interfaces of GTPv1 messages.
  `data/gtp.py` reads the GTP tables.
- `curated/pfcp.yaml`: the PFCP header layout, IE names that message tables
  spell differently from Table 8.1.2-1, and the Appl. columns' interfaces.
  `data/pfcp.py` reads the PFCP tables.

---
name: telecom-ref
description: "Look up 3GPP Diameter AVP and command codes, flag rules, message formats (ABNF), applications, GTPv2-C, GTPv1-C, and GTPv1-U message types, IE tables, IE types, cause values, extension headers, and header layouts, PFCP (Sxa/Sxb/Sxc/N4/N4mb) message types, IE tables, IE types, cause values, and the header, EPC/CUPS/IMS/5GC interfaces, network functions, 5GC SBI services as REST APIs (producer, consumers, operations, base URI, HTTP method and path of every resource, operationIds, bodies, parameters, every response status, schema contents, callbacks, and which method and path each stage-2 operation uses, from the REL-19 OpenAPI files), and protocols (Rel-18 for everything but the SBI APIs) with the telecom_ref_lookup tool or bb telecom-ref, instead of recalling them from memory. Also reads the EPC, 5GC, interworking, IMS, and roaming architecture diagrams as text."
---

# Telecom reference

The telecom-ref plugin bundles a 3GPP reference built from public
IANA, IETF, and 3GPP sources: every IANA and TS 29.230 Diameter application,
command, and AVP, every GTP message, IE type, cause value, and extension
header of TS 29.274 (GTPv2-C, with the Sv messages of TS 29.280), TS 29.060
(GTPv1-C), and TS 29.281 (GTPv1-U), every PFCP message, IE type, and
cause value of TS 29.244, plus EPC, CUPS, IMS, 5GC, and legacy
interfaces and network functions, the 5GC SBI services of TS 23.502 and related specs (producer,
consumers, operations, stage-2 and stage-3 clauses, and the HTTP API from the stage-3 OpenAPI file),
and the protocols the
interfaces carry. Entries cross-link: AVP → commands that carry it →
application → interface → network functions, and protocol → interfaces,
service → producer, consumers, and the reference points it realizes.

Use it whenever a task needs an AVP or command code, a vendor ID, a data
type, M/V/P flag rules, the AVPs of a message, a GTP message type, IE type,
cause value, or extension header value, the IEs of a GTP message with their
presence (M, C, CO, O) and instance, a PFCP message type, IE type, or cause
value, the IEs of a PFCP message with their presence and the reference points
they apply on, a GTP or PFCP header field, an SBI API's base URI, the HTTP
method and path of an SBI operation, an operationId, or which interface or
node uses something. Do not recall these from memory; codes, flag rules, and
IE instances are easy to get wrong. Cite the spec clause the result gives.

## Agent tool

`telecom_ref_lookup({ query, kind?, interface?, protocol?, limit?, detail? })`

- `query`: an abbreviation (`ULR`, `F-TEID`), a name (`Subscription-Data`,
  `Create Session Request`, `PDU Session Container`, `Session Establishment
  Request`, `Create PDR`), a code (`316`,
  `AVP 1400`, `0x85`), an interface (`S6a`), a network function (`HSS`), an
  SBI service (`Nnrf_NFDiscovery`) or its apiName (`nnrf-disc`), an SBI
  operation (see [SBI](#sbi)), a protocol (`PFCP`, `GTPv2-C`, `SBI`), or an
  entity id (`diam.avp/10415/1400`, `gtp.msg/v2c/32`, `pfcp.msg/50`). A protocol name also
  matches the interfaces that carry it. A query may start with a GTP version
  (`gtpv2`, `gtpv2c`, `gtpv1c`, `gtpu`, `gtpv1u`) and then a kind word
  (`msg`, `ie`, `cause`, `ext`): `gtpv2 32`, `gtpv2 ie 87`,
  `gtpv2 cause 64`, `gtp-u ext 0x85`. PFCP works the same way: `pfcp 50`,
  `pfcp ie 56`, `pfcp cause 64`.
- `kind`: `cmd`, `avp`, `app`, `if`, `nf`, `svc` (SBI service), `proto`,
  `gtpmsg` (GTP message), `gtpie` (GTP IE type), `gtpcause` (GTP cause
  value), `gtpext` (GTP extension header), `pfcpmsg` (PFCP message),
  `pfcpie` (PFCP IE type), or `pfcpcause` (PFCP cause value).
- `interface`: an interface name or id, such as `Gx` or `if/Gx`.
- `protocol`: a protocol name, alias, or id, such as `GTPv2-C`, `GTPv1-C`,
  `GTP-U` (or `GTPv1-U`), `v2c`, `PFCP`, or `proto/GTPv2-C`. It keeps the
  protocol, its GTP or PFCP entries, and the interfaces that carry it.
- `limit`: 1 to 20 matches, 5 by default.
- `detail`: for SBI services and operations, print every HTTP operation with
  its operationId, parameters, bodies, and every response status, and each
  stage-2 operation with its mapping and stage-3 clause. Off by default.

When the query names one entry exactly, the result starts with its full
entry (children, parents, carrying commands, applications, interfaces, for
commands every application's message format, and for GTP and PFCP messages
every IE table), then lists other matches. With `kind`, `interface`, or `protocol`
set, a single exact match within the filters gets its full entry too, so
`{ query: "87", kind: "gtpie", protocol: "GTPv2-C" }` prints F-TEID in full.

## CLI

```
bb telecom-ref search <query> [--kind cmd|avp|app|if|nf|svc|proto|gtpmsg|gtpie|gtpcause|gtpext|pfcpmsg|pfcpie|pfcpcause] [--interface <name>] [--protocol <name>] [--limit 1-20] [--detail] [--json]
bb telecom-ref show <id | exact key> [--detail] [--json]
bb telecom-ref diagram list [--json]
bb telecom-ref diagram show <diagram id> [--json]
```

- `search` prints the best matches as markdown blocks with a fact line,
  summary, spec reference, and id. It exits 1 when nothing matches.
- `show` prints one entry with its cross-links. It fails with a hint when the
  key matches more than one entry; run `search` and pass the id.
- `--detail` prints SBI APIs in full, as the tool's `detail` does. `search`
  prints matching SBI operations first; with `--json` it prints
  `{ operations, entities }` when the query names SBI operations.

## SBI

Each SBI service entry carries the HTTP APIs that implement it, read from
the OpenAPI files of the 3GPP forge repository `all/5G_APIs` at release
REL-19, commit `e4979d6e1d0d181b5a97cc4732855128a1772e64`: the same files the
plugin's API docs page shows (the API section names the release, the file,
its API version, the spec clause, and the annex). Diameter, GTP, PFCP, the
interfaces, the network functions, and the stage-2 service operations,
producers, and consumers are Rel-18.

- Compact output (the default) prints, per API, the base URI
  (`{apiRoot}/nudm-sdm/v2`, TS 29.501 §4.4.1) and a table of every method
  and path relative to it, the stage-2 operation each carries, and its
  summary; custom operations are marked `(custom)`. Then the callbacks the
  producer sends to URIs the consumer gave, and the stage-2 operations with
  no confirmed mapping. APIs over 40 operations print the first 40; look up
  a path to narrow them.
- Lookups work both ways. By service or apiName (`Nudm_SDM`, `nudm-sdm`);
  by stage-2 operation (`Nudm_SDM_Get`, `Nsmf_PDUSession_CreateSMContext`),
  which prints the methods and paths it maps to; by operationId
  (`GetNSSAI`); or by path, optionally with a method and an API name
  (`/sm-contexts`, `POST /sm-contexts`, `nnrf-disc /nf-instances`,
  `{apiRoot}/nudm-sdm/v2/{supi}/nssai`). Path variables match whatever they
  are called. Up to four matching operations print in full: URI,
  operationId, query, header, and path parameters (type, required, enum), the
  request body with its schema attributes, every response status with its body,
  headers, and attributes, callbacks, and the stage-2 operation. `detail`
  opens nested schemas several levels. A schema name (`SmContextCreateData`,
  `AccessType`) prints its attributes, types, required fields, enums, limits,
  and the operations that use it; the OpenAPI files' own descriptions are used.
- A stage-2 operation is mapped only where its Rel-18 stage-3 clause names
  the resource, custom operation, URI, or callback and that method and path
  are still in the REL-19 file. An unmapped operation is
  listed as such; do not infer its method and path from the API table. Most
  NEF northbound services (TS 29.522) are unmapped because that spec
  describes them by procedure.
- `show proto/SBI` explains the conventions: HTTP/2 and JSON, the URI
  structure, request/response and custom operations, subscribe/notify with
  callbacks, NRF registration and discovery, OAuth 2.0 tokens and TLS,
  direct and SCP routing with the 3gpp-Sbi headers, multipart bodies for N1
  and N2 data, ProblemDetails errors, and N32 between SEPPs, each with its
  clause.


## GTP

GTP entries come from the newest Rel-18 versions in the 3GPP archive:
TS 29.274 V18.8.0 (GTPv2-C), TS 29.280 V18.0.0 (Sv), TS 29.281 V18.4.0
(GTPv1-U), and TS 29.060 V18.0.0 (GTPv1-C). Every value is read from the
spec's own tables.

- Messages (`gtp.msg/<version>/<type>`): type value, the reply and what it
  replies to (Create Session Request → Response, Modify Bearer Command →
  Modify Bearer Failure Indication, Context Response → Context
  Acknowledge), the GTPv2-C Initial and Triggered marks, the interfaces, and
  the message IE tables. GTPv2-C messages take their interfaces and their
  sender and receiver from the group headings of TS 29.274 Table 6.1-1 (and
  its S3/S10/S16/N26 columns); the flow is end to end, so Create Session
  Request reads SGSN/MME/TWAN/ePDG → PGW, and the SGW in between is implied.
  GTPv1-U messages run on every interface TS 29.281 §1 lists (End Marker
  excepted on N19, §7.3.2.3); GTPv1-C messages on Gn and Gp.
- IE tables print one line per row: `name: IE type (value), presence,
  instance`. A grouped IE's table (Bearer Context to be created within Create
  Session Request) is nested under its row. GTPv2-C rows with several
  conditions show every presence they take (`C/CO`). TS 29.060 prints some
  messages in variants (SGSN-Initiated and GGSN-Initiated Update PDP Context
  Request); each variant is its own table. Rows of type `MM Context` name one
  of six IE types and link to none.
- IEs (`gtp.ie/<version>/<type>`): name and short name, Fixed, Variable, or
  Extendable, fixed octets, TV or TLV for GTPv1, defining clause, and the
  messages that carry them.
- Causes (`gtp.cause/<version>/<code>`): whether the value is sent in a
  request, or accepts or rejects one in a response. Reserved, spare, and
  "shall not be used" values are left out.
- Extension headers (`gtp.ext/<version>/<type>`, GTPv1-U and GTPv1-C): the
  type value (shown as `0x85`), the comprehension rule bits 8 and 7 give, and
  the specs the clause cites (TS 38.415 for the PDU Session Container).
- `show proto/GTPv2-C`, `proto/GTPv1-C`, or `proto/GTP-U` prints the header
  layout, field by field, with the clause, and lists the messages.
- Versions in ids: `v2c` is GTPv2-C (and Sv), `v1c` GTPv1-C, `v1u` GTPv1-U.
  Interfaces list their GTP messages under `GTP messages`.

Not covered: the octet layouts inside each IE, the condition text of IE
table rows (read the cited clause), and the S101/S121 messages of
TS 29.276.

## PFCP

PFCP entries come from TS 29.244 V18.10.0, the newest Rel-18 version in the
3GPP archive. Every value is read from the spec's own tables: message types
(Table 7.3-1), the message IE tables (§7.4, §7.5), IE types (Table 8.1.2-1),
and cause values (Table 8.2.1-1).

- Messages (`pfcp.msg/<type>`): type value, node or session related (the
  header without or with the SEID), the reply and what it replies to, the
  reference points the Applicability columns of Table 7.3-1 mark, and the IE
  tables. Sxa/Sxb (the combined SGW-C + PGW-C case) counts as applicable
  whenever Sxa or Sxb is.
- IE tables print one line per row: `name: IE type (value), presence, on
  Sxa/Sxb/Sxc/N4/N4mb`. A grouped IE's table (Create PDR, then PDI inside it)
  is nested under its row. A row the spec marks `-` in every Appl. column
  reads `no Appl. column marked`.
- IEs (`pfcp.ie/<type>`): name, grouped or not, Fixed, Variable, or
  Extendable, fixed octets, the defining clause, the grouped IEs it sits in,
  and the messages that carry it. Table 8.1.2-1 gives some IEs one type per
  message (Usage Report is 78, 79, or 80; Update BAR 12 or 86); each message
  table links the one for that message.
- Causes (`pfcp.cause/<code>`): accepts or rejects a request. Reserved and
  spare values are left out.
- `show proto/PFCP` prints the header of §7.2.2 field by field (S, MP, FO,
  SEID, sequence number, message priority) and lists the messages.
  Interfaces list their PFCP messages under `PFCP messages`.

Not covered: the octet layouts inside each IE and the condition text of IE
table rows (read the cited clause).

## Architecture diagrams

The plugin draws the 3GPP reference architectures, each from the spec
figures it cites:

| Id | Diagram | Figures |
| --- | --- | --- |
| `epc-cups` / `epc` | EPC non-roaming, CUPS split or combined gateways, with PCC and untrusted non-3GPP access | TS 23.401 Fig 4.2.1-1, TS 23.214 Fig 4.2.1-1, TS 23.402 Fig 4.2.2-1 |
| `5gc-sba` / `5gc-rp` | 5GC non-roaming, service-based or reference points | TS 23.501 Fig 4.2.3-1, 4.2.3-2 |
| `interworking` | EPC and 5GC interworking (HSS + UDM, SMF + PGW-C, UPF + PGW-U, N26) | TS 23.501 Fig 4.3.1-1 |
| `interworking-roaming-hr` / `interworking-roaming-lbo` | Interworking for a roaming UE, home routed (S8-C, S8-U, N16, N9) or local breakout | TS 23.501 Fig 4.3.2-2, 4.3.2-1 |
| `ims` | IMS, and how the P-CSCF reaches the PCRF (Rx) or PCF (N5) | TS 23.228 Fig 4.0 |
| `ims-roaming-pcscf-visited` / `ims-roaming-pcscf-home` | IMS local breakout with the P-CSCF in the VPLMN (Ici, Izi, S9) or the HPLMN (Gm, S9) | TS 23.228 Fig M.1.1.1, M.2.1.1-1 |
| `epc-roaming-hr` / `epc-roaming-lbo` | EPC roaming, home routed (S8) or local breakout (S9) | TS 23.401 Fig 4.2.2-1, 4.2.2-2 |
| `epc-roaming-n3gpp-hr` / `epc-roaming-n3gpp-lbo` | EPC roaming with non-3GPP access (S2a, S2b, SWd through the 3GPP AAA Proxy) | TS 23.402 Fig 4.2.3-1, 4.2.3-4 |
| `5gc-roaming-hr` / `5gc-roaming-lbo` | 5GC roaming, service-based, with vSEPP and hSEPP over N32-c and N32-f | TS 23.501 Fig 4.2.4-3, 4.2.4-1 |
| `5gc-roaming-hr-rp` / `5gc-roaming-lbo-rp` | 5GC roaming as reference points (N8, N10, N12, N16, N24, N27, N31, N58, N9) | TS 23.501 Fig 4.2.4-6, 4.2.4-4, 4.2.4-7 |

The diagram page offers one row of option buttons per choice that varies in a
family (Roaming, Access, Gateways, View); control-plane lines draw blue and
dashed, user-plane lines orange and solid.

`diagram show <id>` prints a diagram as an adjacency list: each box with
its network function ids, then each interface line as `label (interface
id, protocol, plane): end — end`, then the interfaces the cited figures
show that the diagram leaves out, with the reason. Use it to answer "what
connects to what" for a whole architecture; use `show` or the lookup tool
for one interface. When a lookup or `show` names one entry exactly, its
result ends with `Diagrams:` and the diagrams that draw it.

In the roaming diagrams every line between the VPLMN and the HPLMN is
labelled with its reference point and the role at each end, `v` for the
visited and `h` for the home network: `N27 - vNRF_hNRF`, `S8-C - vSGW_hPGW-C`.
`diagram show` lists them under `Roaming roles`, each with the figure or
clause it comes from, and an interface's lookup or `show` lists the roles
it is drawn with under `Roaming roles (v: VPLMN, h: HPLMN)`, for example
`- N27 - vNRF_hNRF, VPLMN to HPLMN (TS 23.501 §4.2.4, Figure 4.2.4-7):
5gc-roaming-hr-rp, 5gc-roaming-lbo-rp`. `show --json` gives them as
`roaming: [{ label, roles, interPlmn, sources, diagrams }]`.

In bb the diagrams page is at `/plugins/telecom-ref/ref/diagram/<id>`, and
`/plugins/telecom-ref/ref/diagram/<id>/<entity id>` opens it with that
network function or interface picked, for example
`/plugins/telecom-ref/ref/diagram/interworking/if/N26`.

## Reading results

- Ids: `diam.app/<appId>`, `diam.cmd/<code>`, `diam.avp/<vendor>/<code>`
  (vendor 0 is IETF, 10415 is 3GPP), `if/<name>`, `nf/<name>`,
  `svc/<service>` (`svc/Nsmf_PDUSession`), `proto/<name>` (`proto/PFCP`),
  `gtp.msg/v2c/32`, `gtp.ie/v2c/87`, `gtp.cause/v2c/16`, `gtp.ext/v1u/133`,
  `pfcp.msg/50`, `pfcp.ie/1`, `pfcp.cause/64`.
- Flag rules read like `V M must · P must not`.
- ABNF lines use `< x >` fixed, `{ x }` required, `[ x ]` optional, with a
  `n*m` repetition prefix.
- Summaries are written for this reference and are not spec text. For
  normative detail, read the cited clause. Entries without a summary are
  stubs: code, vendor, type, flags, and spec reference only.
- Each entry also has a page in bb at `/plugins/telecom-ref/ref/<id>`; share
  that path when the user wants to browse.

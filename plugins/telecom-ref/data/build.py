# /// script
# requires-python = ">=3.12"
# dependencies = ["python-docx>=1.1", "pyyaml>=6", "olefile>=0.47"]
# ///
"""Builds the telecom-ref dataset from public IANA, IETF, and 3GPP sources.

Downloads (cached under data/.cache/):
  - IANA AAA parameters: AVP codes, application IDs, command codes (CSV).
  - IETF RFC text for the RFCs the IANA AVP registry cites.
  - 3GPP Rel-18 specs from the 3GPP FTP "latest/Rel-18" folders: TS 29.230
    for 3GPP application IDs, command codes, and AVP codes, and each spec
    TS 29.230 cites for AVP flag rules, command formats, and grouped AVPs.
  - The newest Rel-18 versions of the GTP specs from the 3GPP FTP archive:
    TS 29.274 (GTPv2-C), TS 29.280 (Sv), TS 29.281 (GTPv1-U), TS 29.060
    (GTPv1-C), for message, IE, cause, and extension header tables.
  - The newest Rel-18 version of TS 29.244 (PFCP) from the same archive, for
    its message, IE, and cause tables.
  - For each SBI service, the zip of its stage-3 spec from the 3GPP archive at
    the version the dataset cites (the newest Rel-18 one when none is cited),
    plus TS 29.122, TS 29.505, and TS 29.519. Their OpenAPI files give each
    API's resources, methods, operationIds, and callbacks, and their Word
    documents map the stage-2 operations to them (sbi.py, specdoc.py).

Merges curated YAML under data/curated/ (applications, interfaces, network
functions, and per-spec descriptions), computes reverse cross-links, writes
the JSON the plugin bundles, and runs the plugin's dataset validator.

Run from the plugin directory: uv run data/build.py [--offline]

`--only pfcp` rebuilds only the PFCP entries and what links to them (the
PFCP protocol and its reference points, the network functions and interfaces
curated since the last full build, TS 29.244 spec versions, the search index,
and meta) on top of the committed data/*.json, with the same code the full
build runs. It needs only TS 29.244, for machines that cannot convert the
Word 97 specs a full build reads.

`--only sbi` rebuilds only the SBI services' APIs and operation mappings and the
protocol entries (from protocols.yaml) on top of the committed data/*.json. It
reads Word 97 documents itself (specdoc.py), so it runs anywhere.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import pickle
import re
import subprocess
import sys
import time
import urllib.request
import zipfile
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

import docx
import yaml

import gtp
import pfcp
import sbi
import specdoc
from parse import (
    SERVICE_NAME,
    CommandFormat,
    FlagRow,
    GroupedFormat,
    SbiService,
    ServiceTableRow,
    clean_name,
    dedupe_cells,
    docx_flag_rows,
    docx_headings,
    docx_lines,
    docx_service_tables,
    norm_type,
    parse_abnf,
    rfc_command_abbrevs,
    rfc_flag_rows,
    rfc_lines,
    rfc_numbers,
    sbi_services,
    spec_numbers,
)

DATA = Path(__file__).resolve().parent
PLUGIN = DATA.parent
CACHE = DATA / ".cache"
CURATED = DATA / "curated"

RELEASE = 18
IANA_BASE = "https://www.iana.org/assignments/aaa-parameters"
IANA_CSV = {
    "avps": f"{IANA_BASE}/aaa-parameters-1.csv",
    "apps": f"{IANA_BASE}/aaa-parameters-46.csv",
    "commands": f"{IANA_BASE}/aaa-parameters-47.csv",
}
# Diameter reuses RADIUS attribute codes 1-255 as vendor-0 AVP codes (RFC 6733 §4.5).
IANA_RADIUS_CSV = "https://www.iana.org/assignments/radius-types/radius-types-2.csv"
RADIUS_SKIP = re.compile(r"unassigned|reserved|experimental|implementation|allocated|deprecated", re.I)
RFC_URL = "https://www.rfc-editor.org/rfc/rfc{n}.txt"
SPEC_FOLDER = "https://www.3gpp.org/ftp/Specs/latest/Rel-{rel}/{series}_series/"
SPEC_ARCHIVE = "https://www.3gpp.org/ftp/Specs/archive/{series}_series/{number}/"
# The GTP specs, read from the archive's newest Rel-18 version.
GTP_SPECS = ("29.274", "29.280", "29.281", "29.060")
# The PFCP spec, read the same way.
PFCP_SPEC = "29.244"
USER_AGENT = "Mozilla/5.0 (compatible; telecom-ref-build/1.0)"

VENDOR_IETF = 0
VENDOR_3GPP = 10415
VENDOR_NAMES = {VENDOR_IETF: "IETF", VENDOR_3GPP: "3GPP"}

# Applications whose commands and AVPs carry full descriptions.
IN_SCOPE_APPS = {0, 3, 4, 16777216, 16777217, 16777236, 16777238, 16777251, 16777252, 16777255, 16777291,
                 16777309, 16777310, 16777311, 16777312, 16777313, 16777345, 16777346}

# The application an RFC's command formats belong to when the header omits it.
RFC_DEFAULT_APP = {6733: 0, 8506: 4, 7155: 1, 4072: 5, 4004: 2, 4740: 6}
RFC_COMMAND_APP_OVERRIDES = {(6733, 271): 3}


# --------------------------------------------------------------------------
# Downloads


def fetch(url: str, dest: Path, offline: bool) -> Path:
    if dest.exists() and dest.stat().st_size > 0:
        return dest
    if offline:
        raise SystemExit(f"offline and not cached: {url}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                body = response.read()
            tmp = dest.with_suffix(dest.suffix + ".part")
            tmp.write_bytes(body)
            tmp.replace(dest)
            return dest
        except Exception as error:  # noqa: BLE001 - retried, then re-raised
            if attempt == 3:
                raise SystemExit(f"download failed: {url}: {error}") from error
            time.sleep(2 * (attempt + 1))
    raise AssertionError("unreachable")


def spec_version(zip_name: str) -> str:
    """'29272-i70.zip' -> '18.7.0': each version digit is base 36."""
    code = re.search(r"-([0-9a-z]{3})\.zip$", zip_name)
    assert code, zip_name
    return ".".join(str(int(ch, 36)) for ch in code.group(1))


@dataclass
class SpecSource:
    number: str  # "29.272"
    version: str | None
    url: str | None
    path: Path | None


def latest_spec(number: str, offline: bool) -> SpecSource:
    series = number.split(".")[0]
    folder = SPEC_FOLDER.format(rel=RELEASE, series=series)
    listing = fetch(folder, CACHE / f"rel{RELEASE}-{series}-listing.html", offline).read_text("utf-8", "replace")
    compact = number.replace(".", "")
    names = sorted(set(re.findall(rf"\b{compact}-[0-9a-z]{{3}}\.zip", listing)))
    if not names:
        return SpecSource(number, None, None, None)
    return unpack_spec(number, folder + names[-1], offline)


def archive_spec(number: str, offline: bool) -> SpecSource:
    """The newest version of RELEASE in the spec's archive folder: its version code starts with the release in base 36."""
    folder = SPEC_ARCHIVE.format(series=number.split(".")[0], number=number)
    listing = fetch(folder, CACHE / f"archive-{number}-listing.html", offline).read_text("utf-8", "replace")
    release = "0123456789abcdefghijklmnopqrstuvwxyz"[RELEASE]
    names = sorted(set(re.findall(rf"\b{number.replace('.', '')}-{release}[0-9a-z]{{2}}\.zip", listing)))
    if not names:
        raise SystemExit(f"no Rel-{RELEASE} version of TS {number} in {folder}")
    return unpack_spec(number, folder + names[-1], offline)


def unpack_spec(number: str, url: str, offline: bool) -> SpecSource:
    name = url.rsplit("/", 1)[1]
    compact = number.replace(".", "")
    archive = fetch(url, CACHE / "3gpp" / name, offline)
    target = CACHE / "3gpp" / f"{compact}-{spec_version(name)}.docx"
    if target.exists():
        return SpecSource(number, spec_version(name), url, target)
    with zipfile.ZipFile(archive) as zf:
        # Multi-part specs ship one document per part; the first holds the main body.
        members = sorted(m for m in zf.namelist() if m.lower().endswith((".docx", ".doc")))
        if not members:
            return SpecSource(number, spec_version(name), url, None)
        member = members[0]
        if member.lower().endswith(".docx"):
            target.write_bytes(zf.read(member))
        else:
            legacy = target.with_suffix(".doc")
            legacy.write_bytes(zf.read(member))
            # Older specs ship Word 97 files; macOS textutil converts them.
            converted = subprocess.run(["textutil", "-convert", "docx", "-output", str(target), str(legacy)],
                                       capture_output=True)
            if converted.returncode != 0:
                print(f"  cannot convert {member}: {converted.stderr.decode().strip()}", file=sys.stderr)
                return SpecSource(number, spec_version(name), url, None)
    return SpecSource(number, spec_version(name), url, target)


# --------------------------------------------------------------------------
# Sources


def read_csv(path: Path) -> list[dict[str, str]]:
    return list(csv.DictReader(io.StringIO(path.read_text("utf-8"))))


def ref_text_docs(reference: str) -> list[str]:
    docs = [f"RFC {n}" for n in rfc_numbers(reference)]
    docs += [f"TS {n}" for n in spec_numbers(reference)]
    return docs


@dataclass
class Model:
    apps: dict[int, dict] = field(default_factory=dict)
    commands: dict[int, dict] = field(default_factory=dict)
    avps: dict[tuple[int, int], dict] = field(default_factory=dict)
    formats: list[CommandFormat] = field(default_factory=list)
    grouped: list[GroupedFormat] = field(default_factory=list)
    sources: list[dict] = field(default_factory=list)
    spec_versions: dict[str, str | None] = field(default_factory=dict)
    clause_titles: dict[str, dict[str, str]] = field(default_factory=dict)
    # SBI services by name, as load_services merges them across specs.
    services: dict[str, dict] = field(default_factory=dict)
    # The GTP spec documents by number ("29.274").
    gtp_docs: dict[str, Path] = field(default_factory=dict)
    # The TS 29.244 document.
    pfcp_doc: Path | None = None
    # The SBI API counts assemble_sbi reports, for meta.
    sbi_counts: dict = field(default_factory=dict)
    # The schemas the SBI APIs reach and the responses they share, each by "<file>#<name>"; written to data/components.json.
    sbi_schemas: dict = field(default_factory=dict)
    sbi_responses: dict = field(default_factory=dict)
    sbi_files: dict = field(default_factory=dict)


def ref(doc: str, model: Model, clause: str | None = None) -> dict:
    out: dict = {"doc": doc}
    version = model.spec_versions.get(doc)
    if version:
        out["version"] = version
    if clause:
        out["clause"] = clause
    return out


def load_iana(model: Model, offline: bool) -> None:
    paths = {k: fetch(url, CACHE / "iana" / Path(url).name, offline) for k, url in IANA_CSV.items()}
    for key, url in IANA_CSV.items():
        model.sources.append({"name": f"IANA AAA parameters: {key}", "url": url})
    for row in read_csv(paths["apps"]):
        value, name = row["ID Value"].strip(), row["Name"].strip()
        if not value.isdigit() or name.lower() in {"unassigned", "reserved"}:
            continue
        app_id = int(value)
        model.apps[app_id] = {
            "appId": app_id,
            "name": name,
            "vendor": VENDOR_3GPP if name.startswith("3GPP") else VENDOR_IETF,
            "refs": ref_text_docs(row["Reference"]),
        }
    for row in read_csv(paths["commands"]):
        value, name = row["Code Value"].strip(), row["Name"].strip()
        if not value.isdigit() or name.lower() in {"unassigned", "reserved", "experimental code"}:
            continue
        code = int(value)
        abbrevs = re.findall(r"\b([A-Z]{3})\b", name)
        full = re.sub(r"\s*\([^)]*\)\s*", "", name).strip()
        full = re.sub(r"^3GPP-", "", full)
        entry = {"code": code, "ianaName": name, "refs": ref_text_docs(row["Reference"])}
        if abbrevs:
            entry["abbrevs"] = abbrevs[:2]
        if "-" in full and "/" in full and not re.fullmatch(r"[A-Z]{3}\s*/\s*[A-Z]{3}", full):
            entry["pairName"] = full
        model.commands[code] = entry
    radius = fetch(IANA_RADIUS_CSV, CACHE / "iana" / Path(IANA_RADIUS_CSV).name, offline)
    model.sources.append({"name": "IANA RADIUS attribute types", "url": IANA_RADIUS_CSV})
    for row in read_csv(radius):
        value, name = row["Value"].strip(), row["Description"].strip()
        if not value.isdigit() or not 1 <= int(value) <= 255 or RADIUS_SKIP.search(name):
            continue
        model.avps[(VENDOR_IETF, int(value))] = {
            "code": int(value),
            "vendor": VENDOR_IETF,
            "name": clean_name(name),
            "refs": ref_text_docs(row["Reference"]),
        }
    for row in read_csv(paths["avps"]):
        value, name = row["AVP Code"].strip(), row["Attribute Name"].strip()
        if not value.isdigit() or name.lower() in {"unassigned", "reserved"} or name.lower().startswith("reserved"):
            continue
        code = int(value)
        model.avps[(VENDOR_IETF, code)] = {
            "code": code,
            "vendor": VENDOR_IETF,
            "name": clean_name(name),
            "refs": ref_text_docs(row["Reference"]),
        }


def load_29230(model: Model, offline: bool) -> SpecSource:
    source = latest_spec("29.230", offline)
    assert source.path, "TS 29.230 must be available"
    model.spec_versions["TS 29.230"] = source.version
    model.sources.append({"name": f"3GPP TS 29.230 V{source.version}", "url": source.url})
    document = docx.Document(str(source.path))
    for table in document.tables:
        header = dedupe_cells([c.text.strip() for c in table.rows[0].cells])
        rows = [dedupe_cells([c.text.strip() for c in r.cells]) for r in table.rows[1:]]
        if header[:2] == ["Application identifier", "Application"]:
            for cells in rows:
                if len(cells) < 3 or not cells[0].isdigit():
                    continue
                app = model.apps.setdefault(int(cells[0]), {"appId": int(cells[0]), "refs": []})
                app.setdefault("name", cells[1])
                app["vendor"] = VENDOR_3GPP
                app["refs"] = sorted(set(app["refs"]) | {f"TS {n}" for n in spec_numbers(cells[2])})
        elif header[:3] == ["Command code value", "Command name", "Abbreviation"]:
            for cells in rows:
                if len(cells) < 4 or not cells[0].isdigit() or not cells[1]:
                    continue
                code = int(cells[0])
                entry = model.commands.setdefault(code, {"code": code, "refs": []})
                entry["pairName"] = clean_name(cells[1])
                abbrevs = [a.strip() for a in cells[2].split("/") if a.strip()]
                if len(abbrevs) == 2:
                    entry["abbrevs"] = abbrevs
                entry["refs"] = sorted(set(entry["refs"]) | {f"TS {n}" for n in spec_numbers(cells[3])})
        elif header[:3] == ["AVP Code", "Attribute Name", "Data Type"]:
            for cells in rows:
                if len(cells) < 4 or not cells[0].isdigit():
                    continue
                code = int(cells[0])
                spec = cells[3]
                model.avps[(VENDOR_3GPP, code)] = {
                    "code": code,
                    "vendor": VENDOR_3GPP,
                    "name": clean_name(cells[1]),
                    "type": norm_type(cells[2]),
                    "refs": [f"TS {n}" for n in spec_numbers(spec)],
                }
    return source


def merge_flag_rows(model: Model, rows: list[FlagRow], vendor_hint: int, doc: str) -> int:
    merged = 0
    by_name = {norm_key(a["name"]): k for k, a in model.avps.items() if k[0] == vendor_hint}
    for row in rows:
        if row.code is None:
            named = by_name.get(norm_key(row.name))
            if named is None:
                continue
            row.code = named[1]
        key = (vendor_hint, row.code)
        if key not in model.avps and vendor_hint == VENDOR_3GPP and row.code < 256 and doc == "TS 29.061":
            # TS 29.230 reserves 3GPP codes 1-255 for the RADIUS VSAs that TS 29.061 defines.
            model.avps[key] = {"code": row.code, "vendor": VENDOR_3GPP, "name": row.name, "refs": [doc]}
        avp = model.avps.get(key)
        if avp is not None and row.name.endswith("-") and norm_key(avp["name"]).startswith(norm_key(row.name)):
            row.name = avp["name"]  # RFC tables wrap long names onto a second line
        if avp is None or norm_key(avp["name"]) != norm_key(row.name):
            # Some flag tables list AVPs reused from other vendors; match by name.
            other = (VENDOR_IETF if vendor_hint == VENDOR_3GPP else VENDOR_3GPP, row.code)
            if other in model.avps and norm_key(model.avps[other]["name"]) == norm_key(row.name):
                key, avp = other, model.avps[other]
            elif avp is None:
                continue
            elif norm_key(avp["name"]) != norm_key(row.name):
                continue
        if "defined" in avp and avp["defined"]["doc"] != doc and doc not in avp.get("refs", []):
            continue  # a table that only lists an AVP defined elsewhere
        avp["flags"] = {"must": row.must, "may": row.may, "shouldNot": row.should_not, "mustNot": row.must_not}
        if row.type:
            # The defining spec's table is more reliable than the TS 29.230 summary table.
            avp["type"] = row.type
        if row.encr and row.encr.lower() in {"y", "yes", "n", "no"}:
            avp["mayEncrypt"] = row.encr.lower().startswith("y")
        clause = row.clause if row.clause and re.fullmatch(r"(\d+[a-z]?|[A-Z])(\.\d+[A-Za-z]?)*", row.clause) else None
        avp["defined"] = ref(doc, model, clause)
        merged += 1
    return merged


TYPE_SENTENCE = re.compile(
    r"\b([A-Za-z0-9][\w\-]*)\s+AVP\s*\(\s*AVP\s+[Cc]ode\s+(\d+)\s*\)\s+is\s+of\s+type\s+([A-Za-z][\w]*)"
)


def merge_type_sentences(model: Model, text: str, vendor_hint: int) -> int:
    """Fill missing data types from definitions like "The X AVP (AVP Code 1) is of type UTF8String"."""
    merged = 0
    for name, code, kind in TYPE_SENTENCE.findall(re.sub(r"\s+", " ", text)):
        avp = model.avps.get((vendor_hint, int(code)))
        if avp is None or avp.get("type") or norm_key(avp["name"]) != norm_key(name):
            continue
        avp["type"] = norm_type(kind)
        merged += 1
    return merged


def norm_key(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", text.lower())


def load_specs(model: Model, offline: bool) -> None:
    cited = sorted({d[3:] for a in model.avps.values() for d in a.get("refs", []) if d.startswith("TS ")}
                   | {d[3:] for a in model.apps.values() for d in a.get("refs", []) if d.startswith("TS ")}
                   | {d[3:] for c in model.commands.values() for d in c.get("refs", []) if d.startswith("TS ")})
    for number in cited:
        if number == "29.230":
            continue
        source = latest_spec(number, offline)
        doc = f"TS {number}"
        model.spec_versions[doc] = source.version
        if source.path is None:
            continue
        model.sources.append({"name": f"3GPP TS {number} V{source.version}", "url": source.url})
        lines = docx_lines(source.path)
        model.clause_titles[doc] = docx_headings(lines)
        merged = merge_flag_rows(model, docx_flag_rows(source.path), VENDOR_3GPP, doc)
        merge_type_sentences(model, "\n".join(text for text, _ in lines), VENDOR_3GPP)
        commands, grouped = parse_abnf(lines, doc, source.version, None)
        model.formats += commands
        model.grouped += grouped
        write_text_dump(doc, source.version, lines)
        print(f"  {doc} V{source.version}: {merged} flag rows, {len(commands)} command formats, {len(grouped)} grouped",
              file=sys.stderr)


def write_text_dump(doc: str, version: str | None, lines: list[tuple[str, str | None]]) -> None:
    """Plain-text copy of a spec, kept in the cache for description drafting."""
    out = CACHE / "text" / f"{doc.replace(' ', '_')}.txt"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(f"{doc} V{version}\n" + "\n".join(text for text, _ in lines), "utf-8")


def load_rfcs(model: Model, offline: bool) -> None:
    cited = sorted({int(d[4:]) for a in model.avps.values() for d in a.get("refs", []) if d.startswith("RFC ")}
                   | set(RFC_DEFAULT_APP))
    for number in cited:
        url = RFC_URL.format(n=number)
        try:
            path = fetch(url, CACHE / "rfc" / f"rfc{number}.txt", offline)
        except SystemExit as error:
            print(f"  RFC {number}: {error}", file=sys.stderr)
            continue
        doc = f"RFC {number}"
        model.sources.append({"name": doc, "url": url})
        lines = rfc_lines(path.read_text("utf-8", "replace"))
        merged = merge_flag_rows(model, rfc_flag_rows(lines), VENDOR_IETF, doc)
        merge_type_sentences(model, "\n".join(text for text, _ in lines), VENDOR_IETF)
        overrides = {code: app for (rfc, code), app in RFC_COMMAND_APP_OVERRIDES.items() if rfc == number}
        commands, grouped = parse_abnf(lines, doc, None, RFC_DEFAULT_APP.get(number), overrides)
        if number in RFC_DEFAULT_APP:
            model.formats += commands
            for code, entries in rfc_command_abbrevs(lines).items():
                entry = model.commands.get(code)
                if entry is None:
                    continue
                for full, abbrev, is_request in entries:
                    entry.setdefault("rfcNames", {})["request" if is_request else "answer"] = (full, abbrev)
        model.grouped += grouped
        write_text_dump(doc, None, lines)
        print(f"  {doc}: {merged} flag rows, {len(commands)} command formats, {len(grouped)} grouped", file=sys.stderr)


# --------------------------------------------------------------------------
# SBI services


def service_config() -> dict:
    return load_yaml(CURATED / "services.yaml") or {}


def service_prefix(name: str) -> str:
    return name.split("_", 1)[0]


def merge_aliased(found: list[SbiService], canonical) -> list[SbiService]:
    """One service per canonical name, in document order, with the operations of every name filed under it."""
    merged: dict[str, SbiService] = {}
    for service in found:
        name = canonical(service.name)
        target = merged.setdefault(name, SbiService(name, service.doc, service.clause))
        # A name with two underscores is a heading that ran an operation into the service name.
        target.aliases += [a for a in [service.name, *service.aliases]
                           if a != name and a.count("_") == 1 and a not in target.aliases]
        for operation in service.operations:
            if all(o.name.lower() != operation.name.lower() for o in target.operations):
                target.operations.append(operation)
    return list(merged.values())


def assign_table_rows(found: list[SbiService], rows: list[ServiceTableRow], canonical) -> None:
    """Gives each operation the semantics and consumers its service table row lists.

    Table rows name the operation but often split the service name over
    several rows, so a row goes to the service that has the operation: the
    current service when it has it, else the only one, else the first in
    document order after the current one.
    """
    by_name = {s.name: s for s in found}
    order = [s.name for s in found]
    current: str | None = None
    for row in rows:
        label = canonical(row.label) if row.label else ""
        if label in by_name:
            current = label
        op = row.operation.lower()
        has = [n for n in order if any(o.name.lower() == op for o in by_name[n].operations)]
        if not has:
            continue
        if current not in has:
            after = [n for n in has if current is None or order.index(n) > order.index(current)]
            current = (after or has)[0]
        for operation in by_name[current].operations:
            if operation.name.lower() == op:
                operation.semantics = operation.semantics or (row.semantics or "").replace(" / ", "/") or None
                operation.consumers = sorted(set(operation.consumers) | set(row.consumers))


def load_services(model: Model, offline: bool) -> None:
    config = service_config()
    aliases: dict[str, str] = config.get("aliases") or {}
    producers: dict[str, str] = config.get("producers") or {}

    def canonical(name: str) -> str:
        return aliases.get(name, name)

    def record(name: str) -> dict:
        return model.services.setdefault(name, {"name": name, "aliases": [], "operations": {}, "stage2": [], "stage3": None})

    for entry in config.get("stage2", []):
        doc = entry["doc"]
        source = latest_spec(doc.removeprefix("TS "), offline)
        assert source.path, f"{doc} must be available"
        model.spec_versions[doc] = source.version
        model.sources.append({"name": f"3GPP {doc} V{source.version}", "url": source.url})
        found = merge_aliased([s for s in sbi_services(docx_headings(docx_lines(source.path)), doc, tuple(entry["clauses"]))
                               if service_prefix(s.name) in producers], canonical)
        assign_table_rows(found, docx_service_tables(source.path), canonical)
        for service in found:
            out = record(service.name)
            out["aliases"] += [a for a in service.aliases if a not in out["aliases"]]
            if (doc, service.clause) not in out["stage2"]:
                out["stage2"].append((doc, service.clause))
            for operation in service.operations:
                existing = out["operations"].setdefault(operation.name.lower(), {
                    "name": operation.name, "semantics": None, "consumers": []})
                existing["semantics"] = existing["semantics"] or operation.semantics
                existing["consumers"] = sorted(set(existing["consumers"]) | set(operation.consumers))
        print(f"  {doc} V{source.version}: {len(found)} services", file=sys.stderr)

    token = re.compile(rf"\b({SERVICE_NAME})(?=[\s(]|$)")
    for doc in config.get("stage3", []):
        source = latest_spec(doc.removeprefix("TS "), offline)
        assert source.path, f"{doc} must be available"
        model.spec_versions[doc] = source.version
        model.sources.append({"name": f"3GPP {doc} V{source.version}", "url": source.url})
        for clause, title in docx_headings(docx_lines(source.path)).items():
            if clause.split(".")[0] not in {"4", "5", "6"}:
                continue
            for raw in token.findall(title.replace("\xa0", " ")):
                name = canonical(raw)
                if raw.count("_") != 1 or service_prefix(name) not in producers:
                    continue
                out = record(name)
                if raw != name and raw not in out["aliases"]:
                    out["aliases"].append(raw)
                out["stage3"] = out["stage3"] or (doc, clause)
    for name, doc in (config.get("stage3Services") or {}).items():
        if name not in model.services:
            raise SystemExit(f"services.yaml stage3Services names {name}, which no stage-2 spec lists")
        model.services[name]["stage3"] = (doc, None)
        model.spec_versions.setdefault(doc, latest_spec(doc.removeprefix("TS "), offline).version)


def load_gtp(model: Model, offline: bool) -> None:
    for number in GTP_SPECS:
        source = archive_spec(number, offline)
        if source.path is None:
            raise SystemExit(f"TS {number}: the archive holds no Word document")
        model.spec_versions[f"TS {number}"] = source.version
        model.sources.append({"name": f"3GPP TS {number} V{source.version}", "url": source.url})
        model.gtp_docs[number] = source.path
        print(f"  TS {number} V{source.version}", file=sys.stderr)


def load_pfcp(model: Model, offline: bool) -> None:
    source = archive_spec(PFCP_SPEC, offline)
    if source.path is None:
        raise SystemExit(f"TS {PFCP_SPEC}: the archive holds no Word document")
    model.spec_versions[f"TS {PFCP_SPEC}"] = source.version
    model.sources.append({"name": f"3GPP TS {PFCP_SPEC} V{source.version}", "url": source.url})
    model.pfcp_doc = source.path
    print(f"  TS {PFCP_SPEC} V{source.version}", file=sys.stderr)


# Specs the SBI APIs need besides the services' own stage-3 specs: TS 29.122 for the NEF northbound APIs
# TS 29.522 reuses, and TS 29.505 and TS 29.519, whose files TS29504_Nudr_DR.yaml takes its paths from.
# The SBI protocol notes in protocols.yaml also cite TS 29.500, TS 29.501, TS 29.573, and TS 33.501.
SBI_EXTRA_SPECS = ("TS 29.122", "TS 29.505", "TS 29.519", "TS 29.500", "TS 29.501", "TS 29.573", "TS 33.501")
# Specs whose OpenAPI files the APIs' schemas refer to (TS 29.571 holds the common data types). Only their YAML is read.
SBI_LIBRARY_SPECS = ("TS 29.571", "TS 26.510", "TS 29.544", "TS 29.580", "TS 29.532", "TS 29.555", "TS 29.577", "TS 29.309",
                     "TS 26.512", "TS 26.517", "TS 26.532", "TS 28.538", "TS 28.541", "TS 28.623")
# Bumped when specdoc.py reads documents differently, so cached parses are redone.
SPECDOC_CACHE = "specdoc-1"
B36 = "0123456789abcdefghijklmnopqrstuvwxyz"


def spec_zip(doc: str, version: str | None, offline: bool) -> tuple[Path, str, str]:
    """A spec's zip from the 3GPP archive: the given version, or the newest Rel-18 one."""
    number = doc.removeprefix("TS ")
    folder = SPEC_ARCHIVE.format(series=number.split(".")[0], number=number)
    if version is None:
        listing = fetch(folder, CACHE / f"archive-{number}-listing.html", offline).read_text("utf-8", "replace")
        names = sorted(set(re.findall(rf"\b{number.replace('.', '')}-{B36[RELEASE]}[0-9a-z]{{2}}\.zip", listing)))
        if not names:
            raise SystemExit(f"no Rel-{RELEASE} version of {doc} in {folder}")
        name = names[-1]
    else:
        name = f"{number.replace('.', '')}-{''.join(B36[int(x)] for x in version.split('.'))}.zip"
    url = folder + name
    return fetch(url, CACHE / "3gpp" / name, offline), spec_version(name), url


def spec_document(path: Path) -> specdoc.SpecDoc:
    """The Word parts of a spec zip (cover page left out), read once and cached."""
    cached = CACHE / SPECDOC_CACHE / f"{path.stem}.pickle"
    if cached.exists():
        return pickle.loads(cached.read_bytes())
    target = CACHE / SPECDOC_CACHE / path.stem
    target.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path) as zf:
        members = sorted(m for m in zf.namelist() if m.lower().endswith((".doc", ".docx")) and "cover" not in m.lower())
        for member in members:
            zf.extract(member, target)
    document = specdoc.read_spec([target / m for m in members])
    cached.write_bytes(pickle.dumps(document))
    return document


def stage3_doc(service: dict, stage2_docs: set[str]) -> str | None:
    """The stage-3 spec a service entity cites: its last spec reference that is not a stage-2 spec."""
    docs = [r["doc"] for r in service["spec"] if r["doc"] not in stage2_docs]
    return docs[-1] if docs else None


def load_sbi(model: Model, services: list[dict], offline: bool) -> dict[str, sbi.SpecApis]:
    """The stage-3 specs of the services, and the specs their OpenAPI files reuse, at the versions the model cites."""
    config = service_config()
    stage2 = {entry["doc"] for entry in config.get("stage2", [])}
    curated = (load_yaml(CURATED / "openapi.yaml") or {}).get("apis") or {}
    docs = {d for d in (stage3_doc(s, stage2) for s in services) if d}
    docs |= {e["doc"] for entries in curated.values() for e in entries}
    docs |= {ev["doc"] for entries in curated.values() for e in entries for ev in e.get("evidence") or []}
    docs |= set(SBI_EXTRA_SPECS)
    specs: dict[str, sbi.SpecApis] = {}
    for doc in sorted(docs):
        path, version, url = spec_zip(doc, model.spec_versions.get(doc), offline)
        if model.spec_versions.get(doc) != version:
            model.spec_versions[doc] = version
        # The same zip may already be listed under its "latest" folder URL.
        if not any(source["name"] == f"3GPP {doc} V{version}" for source in model.sources):
            model.sources.append({"name": f"3GPP {doc} V{version}", "url": url})
        specs[doc] = sbi.read_zip(path, doc, version, spec_document(path))
        print(f"  {doc} V{version}: {len(specs[doc].files)} OpenAPI files", file=sys.stderr)
    check_protocol_notes(specs)
    for doc in SBI_LIBRARY_SPECS:
        if doc in specs:
            continue
        path, version, url = spec_zip(doc, model.spec_versions.get(doc), offline)
        model.spec_versions[doc] = version
        if not any(source["name"] == f"3GPP {doc} V{version}" for source in model.sources):
            model.sources.append({"name": f"3GPP {doc} V{version}", "url": url})
        specs[doc] = sbi.read_zip(path, doc, version, specdoc.SpecDoc())
        print(f"  {doc} V{version}: schema library, {len(specs[doc].files) + len(specs[doc].libraries)} OpenAPI files", file=sys.stderr)
    every_file = all_openapi_files(specs)
    for api in every_file.values():
        api.externals = every_file
    return specs


def all_openapi_files(specs: dict[str, sbi.SpecApis]) -> dict[str, sbi.OpenApi]:
    """Every OpenAPI file of the loaded specs, API files and schema libraries, by file name."""
    return {name: api for spec in specs.values() for name, api in {**spec.files, **spec.libraries}.items()}


def check_protocol_notes(specs: dict[str, sbi.SpecApis]) -> None:
    """Every clause a protocols.yaml note cites is a heading of that spec, at the version loaded."""
    for item in load_yaml(CURATED / "protocols.yaml") or []:
        for note in item.get("notes", []):
            for cited in note["spec"]:
                doc, _, clause = cited.partition("§")
                doc, clause = doc.strip(), clause.strip()
                if doc not in specs:
                    raise SystemExit(f"protocols.yaml {item['id']} note {note['title']!r}: {doc} is not loaded")
                if clause and clause not in specs[doc].docs.headings:
                    raise SystemExit(f"protocols.yaml {item['id']} note {note['title']!r}: {doc} V{specs[doc].version} "
                                     f"has no clause {clause}")


# The meta counts assemble_sbi adds.
SBI_COUNTS = ("servicesWithApis", "apis", "apiResources", "apiOperations", "schemas", "serviceOperations", "serviceOperationsMapped")


def assemble_sbi(model: Model, services: list[dict], offline: bool) -> dict:
    """Adds `apis`, the operations' HTTP mappings, and `unmapped` to each service entity; returns counts for meta."""
    specs = load_sbi(model, services, offline)
    config = service_config()
    stage2 = {entry["doc"] for entry in config.get("stage2", [])}
    openapi = load_yaml(CURATED / "openapi.yaml") or {}
    curated = openapi.get("apis") or {}
    renamed = openapi.get("stage3Names") or {}
    aliases: dict[str, list[str]] = {}
    for other, canonical in (config.get("aliases") or {}).items():
        aliases.setdefault(canonical, []).append(other)
    unknown = sorted((set(curated) | set(renamed)) - {s["name"] for s in services})
    if unknown:
        raise SystemExit(f"openapi.yaml names services this reference does not list: {unknown}")
    results: dict[str, sbi.ServiceApis] = {}
    pool = sbi.SchemaPool(all_openapi_files(specs))
    for service in services:
        names = [service["name"], *service["aliases"], *aliases.get(service["name"], [])]
        try:
            result = sbi.service_apis(service, names, stage3_doc(service, stage2), specs, curated.get(service["name"]),
                                      renamed.get(service["name"]), pool)
        except ValueError as error:
            raise SystemExit(str(error)) from error
        results[service["name"]] = result
        for line in result.log:
            print(f"  {line}", file=sys.stderr)
    by_name = {s["name"]: s for s in services}
    for service in services:
        result = results[service["name"]]
        for op in result.operations:
            target = result.borrowed.get(op["name"])
            if target:
                other, other_op = target.split(".", 1)
                source = next((o for o in results[other].operations if o["name"] == other_op), None)
                if source is None or not source["http"]:
                    raise SystemExit(f"openapi.yaml {service['name']}: {target} has no HTTP mapping to reuse")
                op.update(http=source["http"], stage3=source["stage3"], missed=source["missed"], via=f"svc/{other}")
        service["apis"] = result.apis
        service["operations"] = result.operations
        service["unmapped"] = [op["name"] for op in result.operations if not op["http"]]
        service["apiNote"] = result.note
        if result.borrowed and not all(o in by_name for o in (t.split(".")[0] for t in result.borrowed.values())):
            raise SystemExit(f"openapi.yaml {service['name']}: borrows from an unknown service")
    ops = sum(len(s["operations"]) for s in services)
    unmapped = sum(len(s["unmapped"]) for s in services)
    model.sbi_schemas = pool.build()
    model.sbi_responses = dict(sorted(pool.responses.items()))
    # The spec and version each file a schema or shared response comes from is shipped in.
    shipped = {name: {"doc": spec.doc, "version": spec.version}
               for spec in specs.values() for name in {**spec.files, **spec.libraries}}
    used = {key.split("#")[0] for key in [*model.sbi_schemas, *model.sbi_responses]}
    model.sbi_files = {name: shipped[name] for name in sorted(used) if name in shipped}
    if pool.unresolved:
        print(f"  schemas in files no loaded spec ships ({len(pool.unresolved)}): {sorted(pool.unresolved)[:12]}", file=sys.stderr)
    files = {a["file"]: a for s in services for a in s["apis"]}
    counts = {
        "servicesWithApis": sum(1 for s in services if s["apis"]),
        "apis": len(files),
        "apiResources": len({(f, o["path"]) for f, a in files.items() for o in a["operations"]}),
        "apiOperations": sum(len(a["operations"]) for a in files.values()),
        "schemas": len(model.sbi_schemas),
        "serviceOperations": ops,
        "serviceOperationsMapped": ops - unmapped,
    }
    print(f"  SBI: {json.dumps(counts)}", file=sys.stderr)
    return counts


def patch_sbi(offline: bool) -> tuple[Model, dict[str, list[dict]]]:
    """The committed dataset with the SBI services' APIs and the protocol entries rebuilt; see `--only sbi`.

    The services' stage-2 data is kept as committed. Their stage-3 reference follows services.yaml
    stage3Services, and protocols are rebuilt from protocols.yaml, keeping the messages and interfaces
    the committed entries list.
    """
    model = Model()
    committed = {name: json.loads((DATA / f"{name}.json").read_text("utf-8")) for name in DATASET_GROUPS}
    meta = json.loads((DATA / "meta.json").read_text("utf-8"))
    model.spec_versions = dict(meta["specVersions"])
    model.sources = list(meta["sources"])
    config = service_config()
    stage2 = {entry["doc"] for entry in config.get("stage2", [])}
    services = committed["services"]
    for service in services:
        wanted = (config.get("stage3Services") or {}).get(service["name"])
        current = stage3_doc(service, stage2)
        if wanted and current != wanted:
            service["spec"] = [r for r in service["spec"] if r["doc"] != current] + [{"doc": wanted}]
    print("3GPP SBI OpenAPI files", file=sys.stderr)
    model.sbi_counts = assemble_sbi(model, services, offline)
    for service in services:
        service["spec"] = [ref(r["doc"], model, r.get("clause")) for r in service["spec"]]
    ref_list = ref_lister(model)
    interfaces = {i["id"]: dict(i, protocols=[]) for i in committed["interfaces"]}
    rebuilt = assemble_protocols(load_yaml(CURATED / "protocols.yaml") or [], interfaces, ref_list,
                                 protocol_headers(load_yaml(CURATED / "gtp.yaml") or {}, load_yaml(CURATED / "pfcp.yaml") or {}))
    old = {p["id"]: p for p in committed["protocols"]}
    if set(rebuilt) != set(old):
        raise SystemExit(f"--only sbi cannot add or remove protocols: {sorted(set(rebuilt) ^ set(old))}")
    for pid, proto in rebuilt.items():
        if proto["interfaces"] != old[pid]["interfaces"]:
            raise SystemExit(f"--only sbi: {pid} would change interfaces; run the full build")
        proto["messages"] = old[pid]["messages"]
    dataset = dict(committed)
    dataset["protocols"] = list(rebuilt.values())
    return model, dataset


def sbi_catalogue(offline: bool) -> list[tuple[str, str]]:
    """Every service the configured specs name, with the clause that names it, for the coverage audit."""
    model = Model()
    load_services(model, offline)
    out = []
    for name, service in sorted(model.services.items()):
        doc, clause = (service["stage2"] or [service["stage3"]])[0]
        out.append((name, f"{doc} §{clause}" if clause else doc))
    return out


# --------------------------------------------------------------------------
# Assembly


def avp_id(vendor: int, code: int) -> str:
    return f"diam.avp/{vendor}/{code}"


def app_id(app: int) -> str:
    return f"diam.app/{app}"


def cmd_id(code: int) -> str:
    return f"diam.cmd/{code}"


def load_yaml(path: Path) -> object:
    return yaml.safe_load(path.read_text("utf-8")) if path.exists() else None


def first_ref(refs: list[str]) -> str | None:
    for doc in refs:
        if doc.startswith("TS ") or doc.startswith("RFC "):
            return doc
    return None


# Normalized AVP name -> (vendor, code) and registered name of each AVP that normalizes to it.
NameIndex = dict[str, list[tuple[tuple[int, int], str]]]


def resolve_name_index(model: Model) -> NameIndex:
    index: NameIndex = {}
    for key, avp in model.avps.items():
        index.setdefault(norm_key(avp["name"]), []).append((key, avp["name"]))
    return index


def resolve(name: str, doc: str, index: NameIndex, aliases: dict[str, str]) -> str | None:
    name = aliases.get(name, name)
    entries = index.get(norm_key(name), [])
    if not entries:
        return None
    preferred = VENDOR_IETF if doc.startswith("RFC") else VENDOR_3GPP

    # Names that differ only in case, as Service-Id 855 and Service-ID 3103 do, go to the
    # exact match. A RADIUS attribute (code < 256) can share a name with a Diameter-native
    # AVP, as Service-Selection 146 and 493 do; Diameter command formats mean the latter.
    def rank(entry: tuple[tuple[int, int], str]) -> tuple:
        (vendor, code), registered = entry
        return (registered != name, vendor != preferred, code < 256, vendor, code)

    key, _ = min(entries, key=rank)
    return avp_id(*key)


def ref_lister(model: Model):
    """Curated spec references ("TS 23.501 §4.2.7" or {doc, clause}) to SpecRef dicts with the doc's version."""

    def ref_list(refs: list) -> list[dict]:
        out = []
        for r in refs:
            if isinstance(r, str):
                doc, _, clause = r.partition("§")
                out.append(ref(doc.strip(), model, clause.strip() or None))
            else:
                out.append(ref(r["doc"], model, r.get("clause")))
        return out

    return ref_list


def nf_entity(nf: dict, ref_list) -> dict:
    nid = f"nf/{nf['id']}"
    return {
        "id": nid,
        "kind": "nf",
        "name": nf["name"],
        "fullName": nf.get("fullName"),
        "generations": nf.get("generations", []),
        "description": nf.get("description"),
        "replaces": [f"nf/{x}" for x in nf.get("replaces", [])],
        "replacedBy": [],
        "aliases": nf.get("aliases", []),
        "spec": ref_list(nf.get("spec", [])),
        "interfaces": [],
        "services": [],
    }


def interface_entity(item: dict, ref_list) -> dict:
    iid = f"if/{item['id']}"
    return {
        "id": iid,
        "kind": "if",
        "name": item["name"],
        "generations": item.get("generations", []),
        "endpoints": [f"nf/{e}" for e in item.get("endpoints", [])],
        "protocol": item.get("protocol"),
        "apps": [app_id(a) for a in item.get("apps", [])],
        "protocols": [],
        "services": [],
        "gtpMessages": [],
        "pfcpMessages": [],
        "description": item.get("description"),
        "aliases": item.get("aliases", []),
        "spec": ref_list(item.get("spec", [])),
    }


def assemble(model: Model) -> dict[str, list[dict]]:
    apps_yaml = load_yaml(CURATED / "apps.yaml") or {}
    curated_apps = apps_yaml.get("apps") or {}
    format_clauses = apps_yaml.get("formatClauses") or {}
    interfaces = load_yaml(CURATED / "interfaces.yaml") or []
    nfs = load_yaml(CURATED / "nfs.yaml") or []
    aliases = (load_yaml(CURATED / "aliases.yaml") or {}).get("avpNames", {})
    descriptions: dict[str, dict] = {}
    for path in sorted((CURATED / "descriptions").glob("*.yaml")):
        data = load_yaml(path) or {}
        descriptions[path.stem] = data

    index = resolve_name_index(model)
    unresolved: dict[str, int] = {}
    ref_list = ref_lister(model)

    # Grouped AVP children, keyed by AVP id. The defining spec wins over a
    # spec that repeats another's definition.
    children: dict[str, list[dict]] = {}
    child_source: dict[str, str] = {}
    for g in model.grouped:
        vendor = g.vendor if g.vendor is not None else (VENDOR_IETF if g.doc.startswith("RFC") else None)
        if vendor is None:
            continue
        key = (vendor, g.code)
        if key not in model.avps or norm_key(model.avps[key]["name"]) != norm_key(g.name):
            continue
        target = avp_id(*key)
        defined = model.avps[key].get("defined", {}).get("doc") or first_ref(model.avps[key].get("refs", []))
        if target in children and child_source[target] == defined and g.doc != defined:
            continue
        resolved = []
        for r in g.avps:
            rid = None if r.name == "AVP" else resolve(r.name, g.doc, index, aliases)
            if rid is None and r.name != "AVP":
                unresolved[r.name] = unresolved.get(r.name, 0) + 1
            resolved.append(r.to_json(rid))
        children[target] = resolved
        child_source[target] = g.doc

    # Command formats, keyed by command code then (app, direction). The spec
    # that owns the application wins when two specs print a format.
    formats: dict[int, dict[tuple[int | None, str], dict]] = {}
    for f in model.formats:
        if f.name.startswith("Example"):
            continue  # RFC 6733 §3.3 illustrates the ABNF with an example command
        if f.app is None:
            f.app = clause_app(format_clauses.get(f.doc, {}), f.clause)
        if f.app is None:
            continue
        direction = "request" if f.request else "answer"
        avps = []
        for r in f.avps:
            rid = None if r.name == "AVP" else resolve(r.name, f.doc, index, aliases)
            if rid is None and r.name != "AVP":
                unresolved[r.name] = unresolved.get(r.name, 0) + 1
            avps.append(r.to_json(rid))
        app_docs = model.apps.get(f.app, {}).get("refs", [])
        entry = {
            "app": app_id(f.app),
            "direction": direction,
            "name": f.name,
            "proxiable": f.proxiable,
            "avps": avps,
            "spec": ref(f.doc, model, f.clause),
        }
        slot = formats.setdefault(f.code, {})
        existing = slot.get((f.app, direction))
        if existing is None or (f.doc in app_docs and existing["spec"]["doc"] not in app_docs):
            slot[(f.app, direction)] = entry
        if f.code not in model.commands:
            model.commands[f.code] = {"code": f.code, "refs": [f.doc]}
        if f.app not in model.apps:
            model.apps[f.app] = {"appId": f.app, "name": f"Application {f.app}", "refs": [f.doc]}

    # ---- applications
    apps_out: dict[str, dict] = {}
    for number, app in sorted(model.apps.items()):
        curated = curated_apps.get(number, {})
        refs = ref_list(curated.get("spec", [])) or [ref(d, model) for d in app.get("refs", [])]
        name = app.get("name", f"Application {number}")
        apps_out[app_id(number)] = {
            "id": app_id(number),
            "kind": "app",
            "appId": number,
            "name": name,
            "short": curated.get("short") or (name[5:] if name.startswith("3GPP ") else None),
            "vendor": app.get("vendor", VENDOR_IETF),
            "description": curated.get("description"),
            "spec": refs,
            "commands": [],
            "interfaces": [],
        }

    # ---- commands
    cmd_desc: dict[int, dict] = {}
    avp_desc: dict[tuple[int, int] | str, dict] = {}
    for doc, data in descriptions.items():
        for code, entry in (data.get("commands") or {}).items():
            cmd_desc[int(code)] = {**entry, "_doc": doc}
        for key, entry in (data.get("avps") or {}).items():
            avp_desc[str(key)] = {**entry, "_doc": doc}

    commands_out: dict[str, dict] = {}
    for code, cmd in sorted(model.commands.items()):
        fmts = sorted(formats.get(code, {}).values(),
                      key=lambda f: (int(f["app"].split("/")[1]), f["direction"] != "request"))
        request, answer = command_names(cmd, fmts)
        for f in fmts:
            # Name abbreviation-named formats (<CER>) by the full message name, when one is known.
            full = (request if f["direction"] == "request" else answer or {"name": ""})["name"]
            if ABBREV.fullmatch(f["name"]) and full.endswith(("-Request", "-Answer")):
                f["name"] = full
        req_name = request["name"]
        name = re.sub(r"-Request$", "", req_name)
        curated = cmd_desc.get(code, {})
        doc_refs = [ref(d, model) for d in cmd.get("refs", [])]
        spec = ref_list(curated.get("spec", [])) or [f["spec"] for f in fmts if f["direction"] == "request"][:1] or doc_refs
        apps = sorted({f["app"] for f in fmts} | {app_id(a) for a in curated.get("apps", [])})
        commands_out[cmd_id(code)] = {
            "id": cmd_id(code),
            "kind": "cmd",
            "code": code,
            "name": name,
            "request": request,
            "answer": answer,
            "description": curated.get("description"),
            "flow": nf_flow(curated.get("flow")),
            "apps": apps,
            "formats": fmts,
            "spec": spec,
            "interfaces": [],
        }
        for a in apps:
            if a in apps_out:
                apps_out[a]["commands"].append(cmd_id(code))

    # ---- AVPs
    avps_out: dict[str, dict] = {}
    for (vendor, code), avp in sorted(model.avps.items()):
        aid = avp_id(vendor, code)
        curated = avp_desc.get(f"{vendor}/{code}", {})
        defined = avp.get("defined")
        refs = [defined] if defined else [ref(d, model) for d in avp.get("refs", [])[:1]]
        refs += ref_list(curated.get("spec", []))
        avps_out[aid] = {
            "id": aid,
            "kind": "avp",
            "code": code,
            "vendor": vendor,
            "name": avp["name"],
            "type": avp.get("type"),
            "flags": avp.get("flags"),
            "mayEncrypt": avp.get("mayEncrypt"),
            "description": curated.get("description"),
            "spec": dedupe_refs(refs),
            "children": children.get(aid, []),
            "parents": [],
            "carriedIn": [],
            "apps": [],
            "interfaces": [],
        }

    for aid, avp in avps_out.items():
        for child in avp["children"]:
            if child["avp"] and child["avp"] in avps_out:
                parents = avps_out[child["avp"]]["parents"]
                if aid not in parents:
                    parents.append(aid)
    for cid, cmd in commands_out.items():
        for f in cmd["formats"]:
            for r in f["avps"]:
                if r["avp"] and r["avp"] in avps_out:
                    carried = avps_out[r["avp"]]["carriedIn"]
                    if cid not in carried:
                        carried.append(cid)

    # AVP -> applications: directly carried, or reachable through grouped parents.
    for cid, cmd in commands_out.items():
        for f in cmd["formats"]:
            seen: set[str] = set()
            stack = [r["avp"] for r in f["avps"] if r["avp"]]
            while stack:
                current = stack.pop()
                if current in seen or current not in avps_out:
                    continue
                seen.add(current)
                apps = avps_out[current]["apps"]
                if f["app"] not in apps:
                    apps.append(f["app"])
                stack += [c["avp"] for c in avps_out[current]["children"] if c["avp"]]

    # ---- interfaces and network functions
    nfs_out: dict[str, dict] = {}
    for nf in nfs:
        nfs_out[f"nf/{nf['id']}"] = nf_entity(nf, ref_list)
    for nid, nf in nfs_out.items():
        for old in nf["replaces"]:
            if old in nfs_out:
                nfs_out[old]["replacedBy"].append(nid)

    interfaces_out: dict[str, dict] = {}
    for item in interfaces:
        iid = f"if/{item['id']}"
        interfaces_out[iid] = interface_entity(item, ref_list)
        for endpoint in interfaces_out[iid]["endpoints"]:
            if endpoint in nfs_out:
                nfs_out[endpoint]["interfaces"].append(iid)
        for a in interfaces_out[iid]["apps"]:
            if a in apps_out:
                apps_out[a]["interfaces"].append(iid)

    gtp_config = load_yaml(CURATED / "gtp.yaml") or {}
    pfcp_config = load_yaml(CURATED / "pfcp.yaml") or {}
    protocols_out = assemble_protocols(load_yaml(CURATED / "protocols.yaml") or [], interfaces_out, ref_list,
                                       protocol_headers(gtp_config, pfcp_config))
    services_out = assemble_services(model, nfs_out, interfaces_out, ref)
    gtp_log: list[str] = []
    gtp_data = [gtp.read_v2(model.gtp_docs, gtp_config, gtp_log),
                gtp.read_v1("v1u", model.gtp_docs["29.281"], gtp_config, gtp_log),
                gtp.read_v1("v1c", model.gtp_docs["29.060"], gtp_config, gtp_log)]
    gtp_out = gtp.assemble_gtp(gtp_data, gtp_config, lambda doc, clause=None: ref(doc, model, clause),
                               nfs_out, interfaces_out, protocols_out, gtp_log)
    for line in gtp_log:
        print(f"  {line}", file=sys.stderr)
    pfcp_out = assemble_pfcp(model, pfcp_config, interfaces_out, protocols_out)

    for cmd in commands_out.values():
        cmd["interfaces"] = sorted({i for a in cmd["apps"] if a in apps_out for i in apps_out[a]["interfaces"]})
    for avp in avps_out.values():
        avp["apps"].sort()
        avp["carriedIn"].sort()
        avp["parents"].sort()
        avp["interfaces"] = sorted({i for a in avp["apps"] if a in apps_out for i in apps_out[a]["interfaces"]})

    in_scope = {app_id(a) for a in IN_SCOPE_APPS}
    for avp in avps_out.values():
        avp["inScope"] = any(a in in_scope for a in avp["apps"])

    top_unresolved = sorted(unresolved.items(), key=lambda kv: -kv[1])[:25]
    if top_unresolved:
        print(f"  unresolved AVP names in formats ({len(unresolved)}): {top_unresolved}", file=sys.stderr)

    return {
        "apps": list(apps_out.values()),
        "commands": list(commands_out.values()),
        "avps": list(avps_out.values()),
        "interfaces": list(interfaces_out.values()),
        "nfs": list(nfs_out.values()),
        "services": list(services_out.values()),
        "protocols": list(protocols_out.values()),
        **gtp_out,
        **pfcp_out,
    }


def protocol_headers(gtp_config: dict, pfcp_config: dict) -> dict[str, dict]:
    """The header layouts curated in gtp.yaml and pfcp.yaml, by protocol name."""
    return {**(gtp_config.get("headers") or {}), **(pfcp_config.get("headers") or {})}


def assemble_pfcp(model: Model, config: dict, interfaces_out: dict[str, dict], protocols_out: dict[str, dict]) -> dict:
    if model.pfcp_doc is None:
        raise SystemExit("TS 29.244 is not loaded")
    log: list[str] = []
    out = pfcp.assemble(pfcp.read(model.pfcp_doc, config), config, lambda doc, clause=None: ref(doc, model, clause),
                        interfaces_out, protocols_out, log)
    for line in log:
        print(f"  {line}", file=sys.stderr)
    return out


def assemble_protocols(protocols: list[dict], interfaces_out: dict[str, dict], ref_list,
                       headers: dict[str, dict]) -> dict[str, dict]:
    """Protocol entities, linked to the interfaces whose protocol text matches them or that they list.

    `headers` holds the header layouts curated in gtp.yaml and pfcp.yaml, by protocol name.
    """
    out: dict[str, dict] = {}
    for item in protocols:
        pid = f"proto/{item['id']}"
        match = re.compile(item["match"]) if item.get("match") else None
        found = [iid for iid, i in interfaces_out.items() if match and i["protocol"] and match.search(i["protocol"])]
        for extra in item.get("interfaces", []):
            iid = f"if/{extra}"
            if iid not in interfaces_out:
                raise SystemExit(f"protocols.yaml: {pid} lists unknown interface {extra}")
            if iid not in found:
                found.append(iid)
        out[pid] = {
            "id": pid,
            "kind": "proto",
            "name": item["name"],
            "fullName": item.get("fullName"),
            "aliases": item.get("aliases", []),
            "transport": item.get("transport"),
            "over": [f"proto/{x}" for x in item.get("over", [])],
            "carries": [],
            "description": item.get("description"),
            "notes": [{"title": n["title"], "text": n["text"], "spec": ref_list(n["spec"])} for n in item.get("notes", [])],
            "spec": ref_list(item.get("spec", [])),
            "interfaces": sorted(found, key=lambda i: interfaces_out[i]["name"].lower()),
            "messages": [],
            "header": protocol_header(headers.get(item["name"]), ref_list),
        }
        for iid in found:
            interfaces_out[iid]["protocols"].append(pid)
    for pid, proto in out.items():
        for lower in proto["over"]:
            if lower not in out:
                raise SystemExit(f"protocols.yaml: {pid} runs over unknown protocol {lower}")
            out[lower]["carries"].append(pid)
    unmatched = sorted(i["name"] for i in interfaces_out.values() if i["protocol"] and not i["protocols"])
    if unmatched:
        print(f"  interfaces whose protocol no protocol entry matches ({len(unmatched)}): {unmatched}", file=sys.stderr)
    return out


def assemble_services(model: Model, nfs_out: dict[str, dict], interfaces_out: dict[str, dict], ref) -> dict[str, dict]:
    """SBI service entities: producer, consumers, operations, and the SBI reference points they realize."""
    config = service_config()
    producers: dict[str, str] = config.get("producers") or {}
    consumer_names: dict[str, str] = config.get("consumerNames") or {}
    ignored = {norm_key(n) for n in config.get("ignoredConsumers") or []}
    descriptions: dict[str, dict] = config.get("services") or {}
    nf_index: dict[str, str] = {}
    for nid, nf in nfs_out.items():
        for key in [nf["name"], *nf["aliases"]]:
            nf_index.setdefault(norm_key(key), nid)
    unknown: dict[str, int] = {}

    def nf_ref(name: str) -> str | None:
        key = norm_key(consumer_names.get(name, name))
        if key in ignored or not key:
            return None
        if key not in nf_index:
            unknown[name] = unknown.get(name, 0) + 1
        return nf_index.get(key)

    sbi_interfaces = [iid for iid, i in interfaces_out.items() if "proto/SBI" in i["protocols"]]
    out: dict[str, dict] = {}
    for name, service in sorted(model.services.items(), key=lambda kv: kv[0].lower()):
        sid = f"svc/{name}"
        producer = f"nf/{producers[service_prefix(name)]}"
        if producer not in nfs_out:
            raise SystemExit(f"services.yaml producers: {producer} is not a network function")
        operations = []
        for operation in service["operations"].values():
            consumers = sorted({c for c in (nf_ref(n) for n in operation["consumers"]) if c})
            operations.append({"name": operation["name"], "semantics": operation["semantics"], "consumers": consumers})
        consumers = sorted({c for o in operations for c in o["consumers"]})
        curated = descriptions.get(name, {})
        spec = [ref(doc, model, clause) for doc, clause in service["stage2"]]
        if service["stage3"]:
            spec.append(ref(service["stage3"][0], model, service["stage3"][1]))
        realized = sorted(
            (iid for iid in sbi_interfaces
             if producer in interfaces_out[iid]["endpoints"]
             and any(c in interfaces_out[iid]["endpoints"] and (c != producer or interfaces_out[iid]["endpoints"].count(c) > 1)
                     for c in consumers)),
            key=lambda i: interfaces_out[i]["name"].lower())
        # The service-based interface the producer exhibits (TS 23.501 §4.2.6) carries every service it produces.
        exhibited = f"if/{service_prefix(name)}"
        if interfaces_out.get(exhibited, {}).get("endpoints") == [producer]:
            realized.insert(0, exhibited)
        out[sid] = {
            "id": sid,
            "kind": "svc",
            "name": name,
            "aliases": service["aliases"],
            "producer": producer,
            "consumers": consumers,
            "operations": operations,
            "description": curated.get("description"),
            "spec": dedupe_refs(spec),
            "interfaces": realized,
        }
        nfs_out[producer]["services"].append(sid)
        for iid in realized:
            interfaces_out[iid]["services"].append(sid)
    if unknown:
        print(f"  service consumers that name no network function: {sorted(unknown.items())}", file=sys.stderr)
    return out


def protocol_header(header: dict | None, ref_list) -> dict | None:
    if header is None:
        return None
    fields = [{"octets": f["octets"], "bits": f.get("bits"), "name": f["name"], "description": f["description"]}
              for f in header["fields"]]
    return {"spec": ref_list([header["spec"]])[0], "fields": fields}


ABBREV = re.compile(r"[A-Z]{3}")


def split_pair(pair: str | None) -> tuple[str | None, str | None]:
    """'Update-Location-Request/Answer' -> ('Update-Location-Request', 'Update-Location-Answer')."""
    if not pair:
        return None, None
    if "Request" not in pair:
        return pair, None
    stem = re.split(r"[-\s]?Request", pair)[0]
    return f"{stem}-Request", f"{stem}-Answer"


def command_names(cmd: dict, fmts: list[dict]) -> tuple[dict, dict | None]:
    """The request and answer {name, abbrev} of a command code.

    Names come from the RFC command table, then the TS 29.230 or IANA pair
    name, then the formats; RFC 6733 formats name themselves by abbreviation
    (<CER>), which only supplies the abbreviation.
    """
    rfc = cmd.get("rfcNames", {})
    pair = dict(zip(("request", "answer"), split_pair(cmd.get("pairName"))))
    abbrevs = dict(zip(("request", "answer"), cmd.get("abbrevs") or []))
    out: dict[str, dict] = {}
    for direction in ("request", "answer"):
        format_names = [f["name"] for f in fmts if f["direction"] == direction]
        rfc_name, rfc_abbrev = rfc.get(direction, (None, None))
        out[direction] = {
            "name": rfc_name or pair[direction] or next((n for n in format_names if not ABBREV.fullmatch(n)), None),
            "abbrev": abbrevs.get(direction) or rfc_abbrev or next((n for n in format_names if ABBREV.fullmatch(n)), None),
        }
    request, answer = out["request"], out["answer"]
    if answer["name"] is None and request["name"] and request["name"].endswith("-Request"):
        answer["name"] = request["name"][: -len("Request")] + "Answer"
    request["name"] = request["name"] or cmd.get("ianaName") or f"Command {cmd['code']}"
    return request, (answer if answer["name"] else None)


def nf_flow(flow: dict | None) -> dict | None:
    """Curated `flow` names NFs by id; the dataset links them as nf/<id>."""
    if not flow:
        return None
    request = flow["request"]
    return {"request": {side: [f"nf/{n}" for n in request.get(side, [])] for side in ("from", "to")}}


def clause_app(mapping: dict[str, int], clause: str | None) -> int | None:
    """The application of the longest clause prefix in `mapping` that covers `clause`."""
    if clause is None:
        return None
    best: tuple[int, int] | None = None
    for prefix, app in mapping.items():
        if clause == prefix or clause.startswith(prefix + "."):
            if best is None or len(prefix) > best[0]:
                best = (len(prefix), app)
    return best[1] if best else None


def dedupe_refs(refs: list[dict]) -> list[dict]:
    out, seen = [], set()
    for r in refs:
        key = (r["doc"], r.get("clause"))
        if key not in seen:
            seen.add(key)
            out.append(r)
    return out


# --------------------------------------------------------------------------
# Search index


def search_keys(entity: dict, protocol_names: dict[str, list[str]]) -> list[str]:
    """Normalized keys, best first. The plugin normalizes queries the same way (search.ts normalize)."""
    keys: list[str] = []
    kind = entity["kind"]
    if kind == "cmd":
        for part in (entity["request"], entity["answer"]):
            if part:
                keys += [part.get("abbrev") or "", part["name"]]
        keys += [entity["name"], str(entity["code"])]
    elif kind == "avp":
        keys += [entity["name"], str(entity["code"])]
    elif kind == "app":
        keys += [entity.get("short") or "", entity["name"], str(entity["appId"])]
    elif kind == "if":
        # The protocols an interface carries come after its own names, so "PFCP" lists N4 and Sxa after PFCP itself.
        keys += [entity["name"], *entity.get("aliases", []), *protocol_names.get(entity["id"], [])]
    elif kind == "nf":
        keys += [entity["name"], entity.get("fullName") or "", *entity.get("aliases", [])]
    elif kind == "svc":
        # The apiName after the names: "nnrf-disc" finds Nnrf_NFDiscovery.
        keys += [entity["name"], *entity.get("aliases", []), *[api["name"] or "" for api in entity.get("apis", [])]]
    elif kind == "proto":
        keys += [entity["name"], entity.get("fullName") or "", *entity.get("aliases", [])]
    elif kind == "gtpmsg":
        keys += [entity["name"], str(entity["type"])]
    elif kind == "gtpie":
        keys += [entity.get("abbrev") or "", entity["name"], *entity.get("aliases", []), str(entity["type"])]
    elif kind == "gtpcause":
        keys += [entity["name"], str(entity["code"])]
    elif kind == "gtpext":
        keys += [entity["name"], f"0x{entity['type']:02x}", str(entity["type"])]
    elif kind == "pfcpmsg":
        # Agents and stage-2 specs often drop the "PFCP" prefix: "Session Establishment Request".
        keys += [entity["name"], pfcp.short_message(entity["name"]), str(entity["type"])]
    elif kind == "pfcpie":
        # "Usage Report (Session Report Request)" is also looked up as "Usage Report".
        keys += [entity["name"], pfcp.bare_name(entity["name"]), str(entity["type"])]
    elif kind == "pfcpcause":
        keys += [entity["name"], str(entity["code"])]
    out: list[str] = []
    for key in keys:
        normalized = norm_key(key)
        if normalized and normalized not in out:
            out.append(normalized)
    return out


# The entity arrays, one data/<name>.json file each, in search index order.
DATASET_GROUPS = ("commands", "apps", "interfaces", "nfs", "services", "protocols", "avps",
                  "gtpMessages", "gtpIes", "gtpCauses", "gtpExtensions", "pfcpMessages", "pfcpIes", "pfcpCauses")


def build_search(dataset: dict[str, list[dict]]) -> list[list]:
    protocol_names: dict[str, list[str]] = {}
    for proto in dataset["protocols"]:
        for iid in proto["interfaces"]:
            protocol_names.setdefault(iid, []).append(proto["name"])
    docs = []
    for group in DATASET_GROUPS:
        for entity in dataset[group]:
            docs.append([entity["id"], search_keys(entity, protocol_names)])
    return docs


# --------------------------------------------------------------------------


def patch_pfcp(offline: bool) -> tuple[Model, dict[str, list[dict]]]:
    """The committed dataset with its PFCP entries rebuilt; see `--only pfcp` in the module docstring.

    Entries the full build derives from specs other than TS 29.244 are kept as committed. Network
    functions, interfaces, and protocols are rebuilt from the curated YAML with the full build's own
    functions, keeping the links other specs gave them (services, GTP messages), so curated additions
    land where a full build would put them.
    """
    model = Model()
    print("3GPP PFCP spec", file=sys.stderr)
    load_pfcp(model, offline)
    committed = {name: json.loads((DATA / f"{name}.json").read_text("utf-8"))
                 for name in DATASET_GROUPS if not name.startswith("pfcp")}
    meta = json.loads((DATA / "meta.json").read_text("utf-8"))
    added_versions = {doc for doc, version in model.spec_versions.items() if meta["specVersions"].get(doc) != version}
    model.spec_versions = {**meta["specVersions"], **model.spec_versions}
    model.sources = [s for s in meta["sources"] if f"TS {PFCP_SPEC} " not in s["name"]] + model.sources
    ref_list = ref_lister(model)

    # Spec references to a spec whose version this run adds, as ref() writes them in a full build.
    def stamp(value):
        if isinstance(value, dict):
            if isinstance(value.get("doc"), str) and value["doc"] in added_versions and set(value) <= {"doc", "version", "clause"}:
                return ref(value["doc"], model, value.get("clause"))
            return {k: stamp(v) for k, v in value.items()}
        if isinstance(value, list):
            return [stamp(v) for v in value]
        return value

    committed = stamp(committed)
    old_nfs = {nf["id"]: nf for nf in committed["nfs"]}
    old_interfaces = {item["id"]: item for item in committed["interfaces"]}
    nfs_out: dict[str, dict] = {}
    for nf in load_yaml(CURATED / "nfs.yaml") or []:
        entity = nf_entity(nf, ref_list)
        entity["services"] = old_nfs.get(entity["id"], {}).get("services", [])
        nfs_out[entity["id"]] = entity
    for nid, nf in nfs_out.items():
        for old in nf["replaces"]:
            if old in nfs_out:
                nfs_out[old]["replacedBy"].append(nid)
    interfaces_out: dict[str, dict] = {}
    for item in load_yaml(CURATED / "interfaces.yaml") or []:
        entity = interface_entity(item, ref_list)
        old = old_interfaces.get(entity["id"], {})
        entity["services"] = old.get("services", [])
        entity["gtpMessages"] = old.get("gtpMessages", [])
        interfaces_out[entity["id"]] = entity
        for endpoint in entity["endpoints"]:
            if endpoint in nfs_out:
                nfs_out[endpoint]["interfaces"].append(entity["id"])
    protocols_out = assemble_protocols(load_yaml(CURATED / "protocols.yaml") or [], interfaces_out, ref_list,
                                       protocol_headers(load_yaml(CURATED / "gtp.yaml") or {}, load_yaml(CURATED / "pfcp.yaml") or {}))
    old_protocols = {p["id"]: p for p in committed["protocols"]}
    for pid, proto in protocols_out.items():
        proto["messages"] = [m for m in old_protocols.get(pid, {}).get("messages", []) if not m.startswith("pfcp.")]
    pfcp_out = assemble_pfcp(model, load_yaml(CURATED / "pfcp.yaml") or {}, interfaces_out, protocols_out)
    dataset = {
        "apps": committed["apps"],
        "commands": committed["commands"],
        "avps": committed["avps"],
        "interfaces": list(interfaces_out.values()),
        "nfs": list(nfs_out.values()),
        "services": committed["services"],
        "protocols": list(protocols_out.values()),
        "gtpMessages": committed["gtpMessages"],
        "gtpIes": committed["gtpIes"],
        "gtpCauses": committed["gtpCauses"],
        "gtpExtensions": committed["gtpExtensions"],
        **pfcp_out,
    }
    return model, dataset


def write_json(name: str, value: object) -> None:
    path = DATA / f"{name}.json"
    path.write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=False) + "\n", "utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--offline", action="store_true", help="use only cached downloads")
    parser.add_argument("--skip-validate", action="store_true", help="do not run the plugin's dataset validator")
    parser.add_argument("--only", choices=["pfcp", "sbi"], help="rebuild only these entries on top of the committed data/*.json")
    args = parser.parse_args()

    if args.only:
        model, dataset = (patch_pfcp if args.only == "pfcp" else patch_sbi)(args.offline)
        if args.only == "pfcp":
            old_counts = json.loads((DATA / "meta.json").read_text("utf-8"))["counts"]
            model.sbi_counts = {k: old_counts[k] for k in SBI_COUNTS if k in old_counts}
        write_dataset(model, dataset, args.skip_validate)
        return

    model = Model()
    print("IANA registries", file=sys.stderr)
    load_iana(model, args.offline)
    print("3GPP TS 29.230", file=sys.stderr)
    load_29230(model, args.offline)
    print("RFCs", file=sys.stderr)
    load_rfcs(model, args.offline)
    print("3GPP specs cited by TS 29.230", file=sys.stderr)
    load_specs(model, args.offline)
    print("3GPP SBI service specs", file=sys.stderr)
    load_services(model, args.offline)
    print("3GPP GTP specs", file=sys.stderr)
    load_gtp(model, args.offline)
    print("3GPP PFCP spec", file=sys.stderr)
    load_pfcp(model, args.offline)

    dataset = assemble(model)
    print("3GPP SBI OpenAPI files", file=sys.stderr)
    model.sbi_counts = assemble_sbi(model, dataset["services"], args.offline)
    write_dataset(model, dataset, args.skip_validate)


def write_dataset(model: Model, dataset: dict[str, list[dict]], skip_validate: bool) -> None:
    counts = {k: len(v) for k, v in dataset.items()}
    counts["avpsDescribed"] = sum(1 for a in dataset["avps"] if a["description"])
    counts["avpsInScope"] = sum(1 for a in dataset["avps"] if a["inScope"])
    counts["commandsWithFormats"] = sum(1 for c in dataset["commands"] if c["formats"])
    counts["gtpMessagesWithIeTables"] = sum(1 for m in dataset["gtpMessages"] if m["ieTables"])
    counts["pfcpMessagesWithIeTables"] = sum(1 for m in dataset["pfcpMessages"] if m["ieTables"])
    counts.update(model.sbi_counts)
    meta = {
        "release": RELEASE,
        "built": date.today().isoformat(),
        "counts": counts,
        "specVersions": {k: v for k, v in sorted(model.spec_versions.items()) if v},
        "sources": sorted({s["url"]: s for s in model.sources}.values(), key=lambda s: s["name"]),
        "inScopeApps": [app_id(a) for a in sorted(IN_SCOPE_APPS)],
        "notice": "Descriptions are summaries written for this reference, not specification text. "
                  "See the cited clause for the normative definition.",
    }
    for name, value in dataset.items():
        write_json(name, value)
    if model.sbi_schemas:
        write_json("components", {"files": model.sbi_files, "schemas": model.sbi_schemas, "responses": model.sbi_responses})
    write_json("search", build_search(dataset))
    write_json("meta", meta)
    print(json.dumps(counts), file=sys.stderr)

    if not skip_validate:
        result = subprocess.run(["npx", "vitest", "run", "--config", "vitest.config.ts", "dataset.test.ts"], cwd=PLUGIN)
        if result.returncode != 0:
            raise SystemExit("dataset validation failed")


if __name__ == "__main__":
    main()

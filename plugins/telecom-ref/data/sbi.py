"""The HTTP APIs of the 5GC SBI services, from the OpenAPI files 3GPP ships in each stage-3 spec's zip.

For every service whose stage-3 spec this reference cites, this reads:

- which OpenAPI file defines the service, from the stage-3 spec's API table ("Service Name |
  Clause | Description | OpenAPI Specification File | apiName | Annex"), its "<service> Service
  API" clause, the spec's only OpenAPI file, or data/curated/openapi.yaml for the NEF northbound
  services TS 29.522 defines by procedure rather than by service;
- from the OpenAPI file: the API's name, version, and base URI, and every path and method with
  its operationId, summary, success status codes, request and response body schemas, and
  callbacks;
- from the stage-3 spec's "Resources and methods overview" and custom operation tables, which
  methods are custom operations (TS 29.501 §4.4.1);
- from the stage-3 spec's service operation clauses, which HTTP method and resource each stage-2
  operation uses, where the clause text names them.

Nothing here is filled in by hand: a stage-2 operation the text does not tie to a method and a
resource stays unmapped and the build lists it.
"""

from __future__ import annotations

import re
import urllib.parse
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from specdoc import SpecDoc, Table, clean

METHODS = ("get", "put", "post", "patch", "delete", "head", "options")
METHOD_WORDS = re.compile(r"\b(GET|PUT|POST|PATCH|DELETE)\b")


def norm(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", text.lower())


def shape(path: str) -> str:
    """A path with its variables blanked, so "/{supi}/nssai" and "/{ueId}/nssai" compare equal."""
    return re.sub(r"\{[^}]*\}", "{}", path.rstrip("/"))


# --------------------------------------------------------------------------
# OpenAPI


@dataclass
class OpenApi:
    file: str
    doc: dict
    # Files its paths point into: TS29504_Nudr_DR.yaml takes its paths from TS29505_Subscription_Data.yaml and others.
    externals: dict[str, "OpenApi"] = field(default_factory=dict)

    def path_item(self, item) -> tuple["OpenApi", dict]:
        """A path item and the file it is written in, following a "<file>#/paths/<pointer>" reference."""
        ref = item.get("$ref") if isinstance(item, dict) else None
        if isinstance(ref, str) and not ref.startswith("#") and "#/paths/" in ref:
            file, pointer = ref.split("#/paths/", 1)
            other = self.externals.get(file)
            if other is None:
                raise ValueError(f"{self.file}: path item points into {file}, which no loaded spec zip ships")
            key = urllib.parse.unquote(pointer).replace("~1", "/").replace("~0", "~")
            target = (other.doc.get("paths") or {}).get(key)
            if not isinstance(target, dict):
                raise ValueError(f"{self.file}: {ref} does not exist in {file}")
            return other, other.resolve(target)
        return self, self.resolve(item)

    def deref(self, node) -> tuple["OpenApi", object]:
        """A $ref, local or into another loaded file ("TS29571_CommonData.yaml#/components/responses/400"), followed to
        its target and the file the target is written in. A reference into a file that is not loaded is returned as it is."""
        api, hops = self, 0
        while isinstance(node, dict) and isinstance(node.get("$ref"), str) and hops < 8:
            file, _, pointer = node["$ref"].partition("#")
            owner = api if not file else api.externals.get(file)
            if owner is None:
                break
            target: object = owner.doc
            for part in pointer.split("/"):
                if part:
                    part = urllib.parse.unquote(part).replace("~1", "/").replace("~0", "~")
                    target = target.get(part) if isinstance(target, dict) else None
            if not isinstance(target, dict):
                break
            api, node, hops = owner, target, hops + 1
        return api, node

    def resolve(self, node):
        """A local $ref ("#/components/...") replaced by its target; other refs are left as they are."""
        seen = 0
        while isinstance(node, dict) and isinstance(node.get("$ref"), str) and node["$ref"].startswith("#/") and seen < 8:
            target = self.doc
            for part in node["$ref"][2:].split("/"):
                target = target.get(part, {}) if isinstance(target, dict) else {}
            node, seen = target, seen + 1
        return node


def ref_name(ref: str) -> str:
    return ref.rsplit("/", 1)[-1]


def schema_label(api: OpenApi, schema) -> str:
    """How a body schema is named: its component name, "array(X)", "map(X)", "X | Y", or its type."""
    if not isinstance(schema, dict):
        return "object"
    if isinstance(schema.get("$ref"), str):
        return ref_name(schema["$ref"])
    for key in ("oneOf", "anyOf"):
        if isinstance(schema.get(key), list):
            return " | ".join(schema_label(api, s) for s in schema[key])
    if isinstance(schema.get("allOf"), list):
        return " & ".join(schema_label(api, s) for s in schema["allOf"])
    kind = schema.get("type")
    if kind == "array":
        return f"array({schema_label(api, schema.get('items'))})"
    if isinstance(schema.get("additionalProperties"), dict):
        return f"map({schema_label(api, schema['additionalProperties'])})"
    if kind == "string" and schema.get("format") == "binary":
        return "binary"
    return kind if isinstance(kind, str) else "object"


# --------------------------------------------------------------------------
# Schemas, bodies, parameters, and responses

LIMIT_KEYS = ("format", "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
              "minLength", "maxLength", "minItems", "maxItems", "default")


ABBREVIATIONS = ("e.g", "i.e", "etc", "vs", "cf", "approx", "incl", "excl", "resp")


def short_text(text, limit: int) -> str | None:
    """The first sentence of a description, cut at `limit` characters. "e.g." and "i.e." do not end it."""
    if not isinstance(text, str):
        return None
    text = re.sub(r"\s+", " ", clean(text))
    if not text:
        return None
    first = text
    for match in re.finditer(r"[.!?](?=\s|$)", text):
        before = text[: match.start()].rsplit(" ", 1)[-1].lower().rstrip(".")
        if before.endswith(ABBREVIATIONS) or re.fullmatch(r"\(?[a-z]", before):
            continue
        first = text[: match.end()]
        break
    return first if len(first) <= limit else first[: limit - 1].rstrip() + "\u2026"


def limits(node: dict) -> dict:
    return {key: node[key] for key in LIMIT_KEYS if node.get(key) is not None}


class SchemaPool:
    """The named schemas the APIs' bodies, parameters, and headers reach, each described once.

    A schema's key is "<file>#<name>" ("TS29571_CommonData.yaml#Snssai"); an inline object a property or a body
    holds gets "<owner key>/<property>". The pool describes only what is reached, following references into other files.
    """

    def __init__(self, files: dict[str, "OpenApi"]):
        self.files = files
        self.defs: dict[str, dict] = {}
        self.anon: dict[str, tuple["OpenApi", dict]] = {}
        self.unresolved: set[str] = set()
        self.todo: list[str] = []
        # Shared responses by "<file>#<name>": described once, referred to by {status, ref}.
        self.responses: dict[str, dict] = {}

    def need(self, key: str) -> str:
        self.todo.append(key)
        return key

    def key_of(self, api: "OpenApi", ref: str) -> str:
        file, _, pointer = ref.partition("#")
        name = urllib.parse.unquote(pointer.rsplit("/", 1)[-1]) if pointer else file
        return self.need(f"{file or api.file}#{name}")

    def inline(self, api: "OpenApi", node: dict, owner: str) -> str:
        self.anon.setdefault(owner, (api, node))
        return self.need(owner)

    def build(self) -> dict[str, dict]:
        """Describes every schema reached, including those only the shared responses reach."""
        while self.todo:
            key = self.todo.pop()
            if key in self.defs or key in self.unresolved:
                continue
            entry = self.anon.get(key)
            if entry is None:
                file, _, name = key.partition("#")
                owner = self.files.get(file)
                node = ((owner.doc.get("components") or {}).get("schemas") or {}).get(name) if owner else None
                entry = (owner, node) if owner is not None and isinstance(node, dict) else None
            if entry is None:
                self.unresolved.add(key)
                continue
            self.defs[key] = describe(entry[0], entry[1], key, self)
        return dict(sorted(self.defs.items()))


def is_inline_object(node) -> bool:
    return isinstance(node, dict) and "$ref" not in node and isinstance(node.get("properties"), dict)


def schema_refs(api: "OpenApi", schema, pool: SchemaPool, owner: str) -> list[str]:
    """The keys of the named (or inline object) schemas a schema mentions: itself, its array items, its map values, its alternatives."""
    if not isinstance(schema, dict):
        return []
    out: list[str] = []
    if isinstance(schema.get("$ref"), str):
        out.append(pool.key_of(api, schema["$ref"]))
    elif is_inline_object(schema):
        out.append(pool.inline(api, schema, owner))
    for combine in ("oneOf", "anyOf", "allOf"):
        for index, branch in enumerate(schema.get(combine) or []):
            out += schema_refs(api, branch, pool, f"{owner}.{combine}{index}")
    if schema.get("type") == "array":
        out += schema_refs(api, schema.get("items"), pool, f"{owner}[]")
    if isinstance(schema.get("additionalProperties"), dict):
        out += schema_refs(api, schema["additionalProperties"], pool, f"{owner}{{}}")
    return list(dict.fromkeys(out))


def enum_values(node: dict) -> list[str]:
    items = node.get("items") if isinstance(node.get("items"), dict) else {}
    values = node.get("enum") or items.get("enum") or []
    return [str(v) for v in values if v is not None]


def prop_info(api: "OpenApi", name: str, schema, required: bool, pool: SchemaPool, owner: str) -> dict:
    node = schema if isinstance(schema, dict) else {}
    out: dict = {"name": name, "type": "object" if is_inline_object(node) else schema_label(api, node)}
    if required:
        out["required"] = True
    refs = schema_refs(api, node, pool, f"{owner}/{name}")
    if refs:
        out["refs"] = refs
    if "$ref" not in node:
        values = enum_values(node)
        if values:
            out["values"] = values
        items = node.get("items") if isinstance(node.get("items"), dict) else {}
        lim = limits(node) or limits(items)
        if lim:
            out["limits"] = lim
        if node.get("nullable"):
            out["nullable"] = True
        text = short_text(node.get("description"), PROP_DESCRIPTION_LIMIT)
        if text:
            out["description"] = text
    return out


PROP_DESCRIPTION_LIMIT = 240


def describe(api: "OpenApi", node: dict, key: str, pool: SchemaPool) -> dict:
    """One schema as the dataset stores it: kind (object, enum, alt, array, map, scalar), type label, and what it holds."""
    out: dict = {"kind": "scalar", "type": "object" if is_inline_object(node) else schema_label(api, node)}
    text = short_text(node.get("description"), 400)
    if text:
        out["description"] = text
    lim = limits(node)
    if lim:
        out["limits"] = lim
    if node.get("nullable"):
        out["nullable"] = True
    refs = schema_refs(api, {k: v for k, v in node.items() if k != "properties"}, pool, key)
    if isinstance(node.get("$ref"), str):
        out.update(kind="alt", combine="allOf", of=[schema_label(api, node)])
    elif isinstance(node.get("enum"), list):
        out.update(kind="enum", values=[str(v) for v in node["enum"] if v is not None])
    else:
        for combine in ("oneOf", "anyOf", "allOf"):
            branches = node.get(combine)
            if not isinstance(branches, list):
                continue
            enums = [b for b in branches if isinstance(b, dict) and isinstance(b.get("enum"), list)]
            rest = [b for b in branches if not any(b is e for e in enums)]
            values = [str(v) for b in enums for v in b["enum"] if v is not None]
            if values:
                # The 3GPP extensible enumeration: anyOf an enumeration and a plain string.
                out.update(kind="enum", values=values)
                if any(isinstance(b, dict) and "$ref" not in b for b in rest):
                    out["open"] = True
                rest = [b for b in rest if isinstance(b, dict) and "$ref" in b]
                if rest:
                    out.update(combine=combine, of=[schema_label(api, b) for b in rest])
            else:
                out.update(kind="alt", combine=combine, of=[schema_label(api, b) for b in rest])
            break
    props = node.get("properties")
    if isinstance(props, dict):
        if out["kind"] == "scalar":
            out["kind"] = "object"
        required = [str(r) for r in node.get("required") or []]
        out["props"] = [prop_info(api, str(name), schema, str(name) in required, pool, key) for name, schema in props.items()]
        missing = [r for r in required if r not in props]
        if missing:
            out["required"] = missing
    elif out["kind"] == "scalar" and (node.get("type") == "object" or "additionalProperties" in node):
        out["kind"] = "map" if isinstance(node.get("additionalProperties"), dict) else "object"
    if node.get("type") == "array" and out["kind"] == "scalar":
        out["kind"] = "array"
    if refs:
        out["refs"] = refs
    return out


def multipart_label(api: OpenApi, schema) -> str | None:
    """A multipart body's parts: "SmContextCreateData + 4 binary parts" for a JSON part and binary ones."""
    schema = api.resolve(schema) if isinstance(schema, dict) else {}
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return None
    json_parts = [schema_label(api, part) for part in properties.values()
                  if isinstance(part, dict) and (part.get("$ref") or part.get("type") != "string")]
    binary = sum(1 for part in properties.values() if isinstance(part, dict) and part.get("format") == "binary")
    parts = [" | ".join(json_parts)] if json_parts else []
    if binary:
        parts.append(f"{binary} binary part{'s' if binary > 1 else ''}")
    return " + ".join(parts) or None


def content_bodies(api: OpenApi, content, pool: SchemaPool, owner: str) -> list[dict]:
    """One body per media type: its label (the JSON schema bare, others with their media type) and the schemas it names."""
    out: list[dict] = []
    if not isinstance(content, dict):
        return out
    for media, body in content.items():
        body_api, body = api.deref(body)
        body = body if isinstance(body, dict) else {}
        schema = body.get("schema")
        label = "object" if is_inline_object(schema) else schema_label(body_api, schema)
        if media in ("application/json", "application/problem+json"):
            shown = label
        elif media.startswith("multipart/"):
            shown = f"{media} ({multipart_label(body_api, schema) or label})"
        else:
            shown = f"{media} ({label})" if label not in ("object", "string") else media
        refs: list[str] = []
        if media.startswith("multipart/"):
            parts = body_api.deref(schema)[1] if isinstance(schema, dict) else {}
            for name, part in ((parts or {}).get("properties") or {}).items():
                if isinstance(part, dict) and part.get("format") != "binary":
                    refs += schema_refs(body_api, part, pool, f"{owner}/{name}")
        else:
            refs = schema_refs(body_api, schema, pool, f"{owner}/{media}")
        entry = {"media": media, "label": shown}
        if refs:
            entry["refs"] = list(dict.fromkeys(refs))
        out.append(entry)
    return out


def read_parameters(api: OpenApi, item: dict, op: dict, pool: SchemaPool, owner: str) -> list[dict]:
    """Query, header, path, and cookie parameters of an operation; an operation's parameter replaces the path item's of the same name and place."""
    merged: dict[tuple[str, str], dict] = {}
    for source in (item.get("parameters"), op.get("parameters")):
        for raw in source or []:
            param_api, param = api.deref(raw)
            if not isinstance(param, dict) or not param.get("name"):
                continue
            where, name = str(param.get("in") or ""), str(param["name"])
            schema = param.get("schema")
            media = None
            if schema is None and isinstance(param.get("content"), dict) and param["content"]:
                media, body = next(iter(param["content"].items()))
                schema = (body or {}).get("schema") if isinstance(body, dict) else None
            node = schema if isinstance(schema, dict) else {}
            entry: dict = {"name": name, "in": where, "type": "object" if is_inline_object(node) else schema_label(param_api, node)}
            if param.get("required") or where == "path":
                entry["required"] = True
            if media:
                entry["media"] = media
            refs = schema_refs(param_api, node, pool, f"{owner}?{name}")
            if refs:
                entry["refs"] = refs
            if "$ref" not in node:
                values = enum_values(node)
                if values:
                    entry["values"] = values
                lim = limits(node) or limits(node.get("items") if isinstance(node.get("items"), dict) else {})
                if lim:
                    entry["limits"] = lim
            text = short_text(param.get("description"), PARAM_DESCRIPTION_LIMIT)
            if text:
                entry["description"] = text
            merged[(where, name)] = entry
    return list(merged.values())


PARAM_DESCRIPTION_LIMIT = 240


def response_entry(api: OpenApi, resp: dict, pool: SchemaPool, owner: str) -> dict:
    """A response without its status: description, bodies, and headers."""
    entry: dict = {}
    text = short_text(resp.get("description"), 200)
    if text:
        entry["description"] = text
    entry["bodies"] = content_bodies(api, resp.get("content"), pool, owner)
    headers = []
    for name, header in (resp.get("headers") or {}).items():
        header_api, header = api.deref(header)
        header = header if isinstance(header, dict) else {}
        schema = header.get("schema") if isinstance(header.get("schema"), dict) else {}
        info: dict = {"name": str(name), "type": schema_label(header_api, schema)}
        if header.get("required"):
            info["required"] = True
        text = short_text(header.get("description"), PARAM_DESCRIPTION_LIMIT)
        if text:
            info["description"] = text
        headers.append(info)
    if headers:
        entry["headers"] = headers
    return entry


def read_responses(api: OpenApi, responses, pool: SchemaPool, owner: str) -> list[dict]:
    """Every response: status code ("200", "4XX", "default") with its description, bodies, and headers.
    A response that is a reference to a shared one (the 4xx and 5xx of TS29571_CommonData.yaml) is
    {status, ref} and the pool holds the response once."""
    out: list[dict] = []
    for status, raw in (responses or {}).items():
        resp_api, resp = api.deref(raw)
        if not isinstance(resp, dict) or "$ref" in resp:
            # A reference into a file this build does not load.
            out.append({"status": str(status), "description": ref_name(str((raw or {}).get("$ref") or ""))})
        elif isinstance(raw, dict) and isinstance(raw.get("$ref"), str):
            file, _, pointer = raw["$ref"].partition("#")
            key = f"{file or api.file}#{pointer.rsplit('/', 1)[-1]}"
            if key not in pool.responses:
                pool.responses[key] = response_entry(resp_api, resp, pool, key)
            out.append({"status": str(status), "ref": key})
        else:
            out.append({"status": str(status), **response_entry(resp_api, resp, pool, f"{owner}/{status}")})
    return out


def body_labels(bodies: list[dict]) -> list[str]:
    return [b["label"] for b in bodies]


def callback_variable(expression: str) -> str:
    """'{$request.body#/callbackReference}' -> 'callbackReference'; other expressions as written."""
    match = re.search(r"#/([^}]*)\}", expression)
    return match.group(1).rsplit("/", 1)[-1] if match else expression


@dataclass
class Callback:
    name: str
    method: str
    uri: str  # the runtime expression, as the OpenAPI file writes it
    request: list[str]
    success: list[str]
    request_bodies: list[dict] = field(default_factory=list)
    responses: list[dict] = field(default_factory=list)


@dataclass
class Operation:
    method: str
    path: str
    operation_id: str | None
    summary: str | None
    success: list[str]
    request: list[str]
    response: list[str]
    callbacks: list[Callback]
    custom: str | None = None
    parameters: list[dict] = field(default_factory=list)
    request_bodies: list[dict] = field(default_factory=list)
    request_required: bool = False
    responses: list[dict] = field(default_factory=list)


def success_codes(responses) -> list[str]:
    return [str(code) for code in (responses or {}) if re.fullmatch(r"2\d\d|2XX", str(code))]


def read_operations(root: OpenApi, pool: SchemaPool | None = None) -> list[Operation]:
    pool = pool or SchemaPool({})
    out: list[Operation] = []
    for path, item in (root.doc.get("paths") or {}).items():
        api, item = root.path_item(item)
        for method in METHODS:
            op = item.get(method)
            if not isinstance(op, dict):
                continue
            owner = f"{api.file}#{op.get('operationId') or method.upper() + ' ' + path}"
            responses = op.get("responses") or {}
            parsed = read_responses(api, responses, pool, owner)
            response: list[str] = []
            for entry in parsed:
                if re.fullmatch(r"2\d\d|2XX", entry["status"]):
                    for body in entry.get("bodies", []):
                        if body["label"] not in response:
                            response.append(body["label"])
            callbacks: list[Callback] = []
            for name, cb in (op.get("callbacks") or {}).items():
                cb = api.resolve(cb)
                for expression, cb_item in (cb or {}).items():
                    cb_item = api.resolve(cb_item)
                    for cb_method in METHODS:
                        cb_op = cb_item.get(cb_method) if isinstance(cb_item, dict) else None
                        if isinstance(cb_op, dict):
                            cb_owner = f"{owner}~{name}"
                            body_api, body_node = api.deref(cb_op.get("requestBody"))
                            bodies = content_bodies(body_api, (body_node or {}).get("content"), pool, f"{cb_owner}/request") if isinstance(body_node, dict) else []
                            callbacks.append(Callback(name, cb_method.upper(), expression, body_labels(bodies),
                                                      success_codes(cb_op.get("responses")), bodies,
                                                      read_responses(api, cb_op.get("responses"), pool, cb_owner)))
            summary = op.get("summary") or op.get("description")
            body_api, body_node = api.deref(op.get("requestBody"))
            bodies = content_bodies(body_api, body_node.get("content"), pool, f"{owner}/request") if isinstance(body_node, dict) else []
            out.append(Operation(method.upper(), path, op.get("operationId"),
                                 clean(summary) if isinstance(summary, str) else None,
                                 success_codes(responses), body_labels(bodies), response, callbacks,
                                 parameters=read_parameters(api, item, op, pool, owner),
                                 request_bodies=bodies,
                                 request_required=bool(isinstance(body_node, dict) and body_node.get("required")),
                                 responses=parsed))
    return out


def base_uri(api: OpenApi) -> tuple[str, str | None, str | None]:
    """The servers URL, with its apiName and apiVersion when it has the {apiRoot}/<apiName>/<apiVersion> form."""
    servers = api.doc.get("servers") or [{}]
    url = str(servers[0].get("url") or "")
    match = re.fullmatch(r"\{apiRoot\}/([^/]+)/(v\d+)", url)
    return url, (match.group(1) if match else None), (match.group(2) if match else None)


def external_doc_version(api: OpenApi) -> str | None:
    """The spec version the file's externalDocs names: the version in which the file last changed."""
    text = str((api.doc.get("externalDocs") or {}).get("description") or "")
    match = re.search(r"(?:\b[Vv]|version )(\d+\.\d+\.\d+)", text)
    return match.group(1) if match else None


# --------------------------------------------------------------------------
# Stage-3 spec tables


@dataclass
class OverviewRow:
    resource: str
    uri: str
    method: str
    custom: str | None
    description: str
    clause: str | None


@dataclass
class NotificationRow:
    name: str
    uri: str
    method: str
    custom: str | None
    clause: str | None


def method_cell(cell: str) -> list[tuple[str, str | None]]:
    """'GET', 'update-sor (POST)', 'PUT/PATCH', 'modify\n(POST)' -> [(method, custom name)]."""
    text = re.sub(r"\s+", " ", cell)
    out: list[tuple[str, str | None]] = []
    for match in re.finditer(r"([A-Za-z][\w\-]*)\s*\(\s*(GET|PUT|POST|PATCH|DELETE)\s*\)|\b(GET|PUT|POST|PATCH|DELETE)\b", text):
        if match.group(2):
            out.append((match.group(2), match.group(1)))
        else:
            out.append((match.group(3), None))
    return out


def resource_name(cell: str) -> str:
    """'Individual PDU session\n(H-SMF or SMF)', 'Nssai (Document)' -> 'Individual PDU session', 'Nssai'."""
    first = cell.split("\n")[0]
    return re.sub(r"\s*\([^)]*\)", "", first).strip()


def relative_uri(uri: str) -> str:
    """'{apiRoot}/nsmf-pdusession/<apiVersion>/sm-contexts' -> '/sm-contexts'."""
    uri = clean(uri).replace(" ", "")
    uri = re.sub(r"^\{apiRoot\}/[^/]+/(?:<apiVersion>|v\d+|\{apiVersion\})", "", uri)
    return uri


def overview_rows(doc: SpecDoc) -> list[OverviewRow]:
    rows: list[OverviewRow] = []
    for table in doc.tables:
        if not table.rows:
            continue
        header = [h.lower() for h in table.rows[0]]
        if len(header) < 3 or not ("resource" in header[0] and "uri" in header[1] and "method" in header[2]):
            continue
        last_name, last_uri = "", ""
        for cells in table.rows[1:]:
            if len(cells) < 3:
                continue
            name = resource_name(cells[0]) or last_name
            uri = relative_uri(cells[1]) or last_uri
            last_name, last_uri = name, uri
            for method, custom in method_cell(cells[2]):
                rows.append(OverviewRow(name, uri, method, custom, cells[3] if len(cells) > 3 else "", table.clause))
    for table in doc.tables:
        if not table.rows:
            continue
        header = [h.lower() for h in table.rows[0]]
        if len(header) >= 3 and "operation name" in header[0] and "uri" in header[1] and "method" in header[2]:
            for cells in table.rows[1:]:
                if len(cells) >= 3 and cells[0] and cells[1]:
                    for method, _ in method_cell(cells[2]):
                        # No resource name: these rows only mark the custom operation, they never match text by name.
                        rows.append(OverviewRow("", relative_uri(cells[1]), method, cells[0], "", table.clause))
    return rows


def notification_rows(doc: SpecDoc) -> list[NotificationRow]:
    rows: list[NotificationRow] = []
    for table in doc.tables:
        if not table.rows:
            continue
        header = [h.lower() for h in table.rows[0]]
        if len(header) >= 3 and header[0].startswith("notification") and "uri" in header[1] and "method" in header[2]:
            for cells in table.rows[1:]:
                if len(cells) >= 3 and cells[0] and cells[1]:
                    for method, custom in method_cell(cells[2]):
                        rows.append(NotificationRow(cells[0], clean(cells[1]).replace(" ", ""), method, custom, table.clause))
    return rows


@dataclass
class ApiTableRow:
    service: str
    clause: str
    file: str
    api_name: str
    annex: str


def api_table(doc: SpecDoc) -> list[ApiTableRow]:
    """Rows of the stage-3 spec's "API Descriptions" table."""
    rows: list[ApiTableRow] = []
    for table in doc.tables:
        if not table.rows or not any("openapi" in h.lower() for h in table.rows[0]):
            continue
        header = [h.lower() for h in table.rows[0]]
        col = {name: next((i for i, h in enumerate(header) if name in h), None)
               for name in ("service", "clause", "openapi", "api", "annex")}
        col["api"] = next((i for i, h in enumerate(header) if h in ("apiname", "api name")), None)
        for cells in table.rows[1:]:
            def get(key: str) -> str:
                index = col[key]
                return cells[index].strip() if index is not None and index < len(cells) else ""
            service = re.sub(r"\s+[Ss]ervice$", "", get("service"))
            if service:
                annex = re.sub(r"^Annex\s+", "", get("annex")).split(" ")[0]
                rows.append(ApiTableRow(service, get("clause"), get("openapi"), get("api"), annex))
    return rows


# --------------------------------------------------------------------------
# A spec zip


@dataclass
class SpecApis:
    doc: str  # "TS 29.503"
    version: str
    docs: SpecDoc
    files: dict[str, OpenApi]
    # OpenAPI files with components but no paths (TS29571_CommonData.yaml): schemas other files refer to.
    libraries: dict[str, OpenApi] = field(default_factory=dict)
    overview: list[OverviewRow] = field(default_factory=list)
    notifications: list[NotificationRow] = field(default_factory=list)
    table: list[ApiTableRow] = field(default_factory=list)

    def clause_of(self, row_clause: str | None, api_clause: str | None) -> bool:
        return api_clause is not None and row_clause is not None and (row_clause == api_clause or row_clause.startswith(api_clause + "."))


def read_zip(path: Path, doc: str, version: str, docs: SpecDoc) -> SpecApis:
    files: dict[str, OpenApi] = {}
    libraries: dict[str, OpenApi] = {}
    with zipfile.ZipFile(path) as zf:
        for member in zf.namelist():
            if member.lower().endswith(".yaml"):
                parsed = yaml.safe_load(zf.read(member).decode("utf-8-sig"))
                if isinstance(parsed, dict) and parsed.get("paths") is not None:
                    files[Path(member).name] = OpenApi(Path(member).name, parsed)
                elif isinstance(parsed, dict) and parsed.get("components"):
                    libraries[Path(member).name] = OpenApi(Path(member).name, parsed)
    out = SpecApis(doc, version, docs, files, libraries)
    out.overview = overview_rows(docs)
    out.notifications = notification_rows(docs)
    out.table = api_table(docs)
    return out


# --------------------------------------------------------------------------
# Which file defines a service


@dataclass
class ApiChoice:
    file: str
    clause: str | None  # the stage-3 clause that defines the API: "6.1"
    annex: str | None
    evidence: str  # how the file was chosen, for the build log and the coverage notes


def api_clause_for(spec: SpecApis, api_name: str | None) -> str | None:
    """The clause whose text says "the <apiName> shall be "x"": its parent is the API's clause."""
    if not api_name:
        return None
    for text, clause in spec.docs.lines:
        if clause and f'"{api_name}"' in text and "apiName" in text:
            return clause.rsplit(".", 1)[0] if "." in clause else clause
    return None


def choose_api(spec: SpecApis, names: list[str]) -> ApiChoice | None:
    """The OpenAPI file of a service known by any of `names`, from the spec's own statements."""
    wanted = {norm(n) for n in names}
    by_api_name = {base_uri(api)[1]: f for f, api in spec.files.items() if base_uri(api)[1]}
    for row in spec.table:
        if norm(row.service) in wanted:
            file = row.file if row.file in spec.files else by_api_name.get(row.api_name) or by_api_name.get(row.api_name.replace("_", "-").lower())
            if not file:
                stem = row.file.replace(".yaml", "").replace("TS29.", "TS29")
                file = next((f for f in spec.files if f.replace(".yaml", "").endswith(stem.split("_", 1)[-1])), None)
            if file:
                return ApiChoice(file, row.clause or None, row.annex or None, f"{spec.doc} API table")
    for clause, title in spec.docs.headings.items():
        match = re.fullmatch(r"(\S+?)\s+(?:Service\s+)?API", title.replace("_ ", "_"))
        if match and norm(match.group(1)) in wanted:
            for text, line_clause in spec.docs.lines:
                if line_clause and line_clause.startswith(clause + "."):
                    api_name = re.search(r'apiName>?"?\s*shall be (?:set to )?"([^"]+)"', text)
                    if api_name and api_name.group(1) in by_api_name:
                        return ApiChoice(by_api_name[api_name.group(1)], clause, None, f"{spec.doc} §{clause} apiName")
    for file in spec.files:
        stem = file.removesuffix(".yaml").split("_", 1)[-1]
        if norm(stem) in wanted:
            api_name = base_uri(spec.files[file])[1]
            return ApiChoice(file, api_clause_for(spec, api_name), None, f"file name {file}")
    if len(spec.files) == 1:
        # A one-API spec whose text names the service: TS 29.507 for Npcf_AMPolicyControl.
        file = next(iter(spec.files))
        title = norm(str((spec.files[file].doc.get("info") or {}).get("title") or ""))
        if any(name in title for name in wanted):
            api_name = base_uri(spec.files[file])[1]
            return ApiChoice(file, api_clause_for(spec, api_name), None, f"the only OpenAPI file of {spec.doc}, titled for the service")
    return None


# --------------------------------------------------------------------------
# Custom operations


def mark_custom(operations: list[Operation], spec: SpecApis, api_clause: str | None) -> None:
    """Sets Operation.custom from the spec's overview and custom operation tables (within the API's clause when known)."""
    rows = [r for r in spec.overview if r.custom and (api_clause is None or spec.clause_of(r.clause, api_clause))]
    if not rows and api_clause is not None:
        rows = [r for r in spec.overview if r.custom]
    for op in operations:
        for row in rows:
            if row.method != op.method:
                continue
            uri = shape(re.split(r"(?<=[\w\-])or(?=\{)", row.uri)[0])
            suffix = re.sub(r"^\{\}", "", uri)
            if shape(op.path) == uri or (suffix != uri and suffix.count("/") == 1 and shape(op.path).endswith(suffix)):
                op.custom = row.custom
                break


# --------------------------------------------------------------------------
# Stage-2 operation -> HTTP


@dataclass
class Mapping:
    method: str
    path: str
    callback: bool = False


@dataclass
class OperationMap:
    name: str
    clause: str  # the stage-3 clause that describes the operation
    http: list[Mapping]
    # Procedures of the clause that send a request whose method and resource the text does not tie to a path.
    missed: int = 0


def op_key(text: str, names: list[str]) -> str:
    """A stage-3 operation heading reduced to its operation name: "Nnwdaf_EventsSubscription_Subscribe service operation" -> "subscribe"."""
    text = re.sub(r"\(.*?\)", "", text)
    text = re.sub(r"\b[Ss]ervice [Oo]perations?\b|\b[Oo]peration\b", "", text)
    key = norm(text)
    for name in sorted({norm(n) for n in names}, key=len, reverse=True):
        if key.startswith(name) and len(key) > len(name):
            return key[len(name):]
    return key


def service_operation_clauses(spec: SpecApis, names: list[str]) -> dict[str, str]:
    """Stage-3 operation clauses of a service: normalized operation name -> clause."""
    wanted = {norm(n) for n in names}
    candidates = [c for c, t in spec.docs.headings.items() if norm(t) == "serviceoperations"]
    chosen: list[str] = []
    for clause in candidates:
        parent = clause.rsplit(".", 1)[0] if "." in clause else clause
        title = spec.docs.headings.get(parent, "")
        if any(name in norm(title) for name in wanted):
            chosen.append(clause)
    def children(clause: str) -> list[tuple[str, str]]:
        depth = clause.count(".") + 1
        return [(c, t) for c, t in spec.docs.headings.items() if c.startswith(clause + ".") and c.count(".") == depth]

    if not chosen:
        # "4 UE Policy Control Service" does not name the service; its operation headings do.
        chosen = [c for c in candidates if any(any(name in norm(t) for name in wanted) for _, t in children(c))]
    if not chosen and len(candidates) == 1:
        chosen = candidates
    out: dict[str, str] = {}
    # Headings that name the operation in full, wherever they sit: "4.2.2 Npcf_SMPolicyControl_Create Service Operation".
    for clause, title in spec.docs.headings.items():
        for name in names:
            match = re.fullmatch(rf"{re.escape(name)}_([A-Za-z][A-Za-z0-9]*)\s+[Ss]ervice\s+[Oo]peration", title.strip())
            if match:
                out.setdefault(norm(match.group(1)), clause)

    for clause in chosen:
        for child, title in children(clause):
            if norm(title) in ("introduction", "general", "void"):
                continue
            if re.search(r"Operations$", title):
                # Namf_Communication groups its operations: "UE Context Operations" -> UEContextTransfer, ...
                for grandchild, sub in children(child):
                    if norm(sub) not in ("introduction", "general", "void"):
                        out.setdefault(op_key(sub, names), grandchild)
                continue
            out.setdefault(op_key(title, names), child)
    return out


def clause_units(spec: SpecApis, clause: str) -> list[list[str]]:
    """The operation clause's text, one unit per direct subclause (each with its own subclauses), or one unit."""
    depth = clause.count(".") + 1
    units: dict[str, list[str]] = {}
    for text, line_clause in spec.docs.lines:
        if not line_clause or not (line_clause == clause or line_clause.startswith(clause + ".")):
            continue
        if line_clause == clause:
            key = clause
        else:
            key = ".".join(line_clause.split(".")[:depth + 1])
        units.setdefault(key, []).append(text)
    return list(units.values())


SENTENCE = re.compile(r"(?<=[.;:])\s+(?=[A-Z0-9])")
CUSTOM_PHRASES = (
    r'["\u201c]([\w\-]+)["\u201d]\s+custom (?:operation|method)',
    r'custom (?:operation|method)\s*:?\s*["\u201c]?([\w\-]+)',
    r'([\w\-]+)\s+custom (?:operation|method)',
)


def map_unit(lines: list[str], operations: list[Operation], rows: list[OverviewRow], notifications: list[NotificationRow],
             notify: bool, operation: str = "") -> list[Mapping]:
    """The (method, path) pairs one unit of an operation clause names.

    `operation` is the stage-2 operation's name. A custom operation of the same name on a resource the
    text names is that operation ("Npcf_SMPolicyControl_Update ... POST request to update an Individual
    SM Policy resource" is the "update" custom operation on it)."""
    text = " ".join(clean(line) for line in lines)
    sentences = [s for s in SENTENCE.split(text) if METHOD_WORDS.search(s)]
    found: list[Mapping] = []

    def add(method: str, path: str, callback: bool = False) -> None:
        mapping = Mapping(method, path, callback)
        if mapping not in found:
            found.append(mapping)

    named_customs = {m.group(1).lower() for pattern in CUSTOM_PHRASES for m in re.finditer(pattern, text, re.I)}
    customs = named_customs | ({operation.lower()} if operation else set())
    words_all = norm(text)

    def named_here(row: OverviewRow) -> bool:
        return len(norm(row.resource)) >= 4 and norm(row.resource) in words_all

    # Custom operations the text names: "(modify custom operation)". Several APIs resources share a custom name
    # ("release" on SM contexts and on PDU sessions); then only those whose resource the text names.
    named_custom = [op for op in operations if op.custom and op.custom.lower() in named_customs]
    if len(named_custom) > 1:
        narrowed = [op for op in named_custom
                    if any(r.custom and r.custom.lower() == op.custom.lower() and shape(r.uri) == shape(op.path) and named_here(r) for r in rows)]
        named_custom = narrowed or named_custom
    for op in named_custom:
        add(op.method, op.path)
    # A custom operation the consumer offers as a callback: "{vsmfPduSessionUri}/transfer-mt-data".
    if not named_custom:
        for op in operations:
            for cb in op.callbacks:
                if any(cb.uri.endswith("/" + name) for name in named_customs):
                    add(cb.method, cb.uri, True)
    if notify:
        variables = {}
        for op in operations:
            for cb in op.callbacks:
                variables.setdefault(norm(callback_variable(cb.uri)), (cb.method, cb.uri))
        for row in notifications:
            var = re.match(r"\{([^}]+)\}", row.uri)
            if var:
                variables.setdefault(norm(var.group(1)), (row.method, row.uri))
        for sentence in sentences:
            words = norm(sentence)
            for var, (method, uri) in variables.items():
                # "the SM Context Status callback reference" names smContextStatusUri.
                stem = re.sub(r"(uri|url|reference|ref)$", "", var)
                if method in sentence and ((len(var) >= 6 and var in words) or (len(stem) >= 8 and stem + "callback" in words)):
                    add(method, uri, True)
        # A notification goes to a callback; resources the text names are the consumer's, not the producer's.
        return found
    for sentence in sentences:
        methods = set(METHOD_WORDS.findall(sentence))
        words = norm(sentence)
        named = [r for r in rows if r.method in methods and len(norm(r.resource)) >= 4 and norm(r.resource) in words]
        # The longest resource names win: "Individual SM context" over "SM contexts" inside it.
        by_method: dict[str, list[OverviewRow]] = {}
        top_name: dict[str, str] = {}
        for r in named:
            by_method.setdefault(r.method, []).append(r)
        for method, group in by_method.items():
            top = max(len(norm(r.resource)) for r in group)
            group = [r for r in group if len(norm(r.resource)) == top]
            top_name[method] = norm(group[0].resource)
            # The plain method on the named resource, or a custom operation on it only when the text names that too.
            chosen = [r for r in group if r.custom is None] or [r for r in group if r.custom and r.custom.lower() in customs]
            for r in chosen:
                for op in operations:
                    if op.method == method and shape(op.path) == shape(r.uri):
                        add(op.method, op.path)
            if not chosen and not notify and method == "POST" and re.search(r"\bcreat", sentence, re.I):
                # "POST request ... to create an "Individual SM Policy" resource": a POST to its parent collection.
                for r in rows:
                    parent = re.sub(r"/\{\}$", "", shape(r.uri))
                    if norm(r.resource) == top_name[method] and parent != shape(r.uri):
                        for op in operations:
                            if op.method == "POST" and not op.custom and shape(op.path) == parent:
                                add(op.method, op.path)
        literal = {shape(relative_uri(m.group(0).rstrip(".,;)'\u201d"))) for m in re.finditer(r"(?:\{apiRoot\}[^\s\"\u201d]*|(?<![\w}>])/[\w{}\-/]+)", sentence)}
        for op in operations:
            if op.method in methods and any(len(item) > 4 and (shape(op.path) == item or shape(op.path).endswith(item)) for item in literal):
                add(op.method, op.path)
    if not found and not notify:
        # Text that names no resource but a URI variable ("a PUT request to the resource ... identified by the
        # {nfId}") or a subscription ("a POST request to create a subscription resource"): the one path that fits.
        for sentence in sentences:
            for method in set(METHOD_WORDS.findall(sentence)):
                same = [op for op in operations if op.method == method and not op.custom]
                hits = {op.path for op in same for var in re.findall(r"\{(\w+)\}", sentence) if op.path.endswith("/{" + var + "}")}
                if not hits and re.search(r"subscription", sentence, re.I):
                    if method == "POST" and re.search(r"\bcreat", sentence, re.I):
                        hits = {op.path for op in same if re.search(r"subscriptions?$", op.path)}
                    elif method in ("PATCH", "PUT", "DELETE", "GET") and re.search(r"individual subscription", sentence, re.I):
                        hits = {op.path for op in same if re.search(r"subscriptions?/\{[^}]+\}$", op.path)}
                if len(hits) == 1:
                    add(method, next(iter(hits)))
    if not found and not notify:
        # A unit with one method whose path the text gives in pieces outside the request sentence: "The request
        # contains the UE's identity (/{supi}), the type of the acknowledgement information (/am-data/sor-ack)".
        methods = set(METHOD_WORDS.findall(" ".join(sentences)))
        if len(methods) == 1:
            method = next(iter(methods))
            pieces = {shape(m.group(0).rstrip(".,;)'\u201d")) for m in re.finditer(r"(?<![\w}>])/[\w{}\-/]+", text)}
            pieces = {p for p in pieces if re.search(r"/[a-z][\w\-]*", p) and len(p) > 4}
            hits = {op.path for op in operations if op.method == method and any(shape(op.path).endswith(p) for p in pieces)}
            if len(hits) == 1:
                add(method, next(iter(hits)))
    if not found and operation and not notify:
        # "invoke the Npcf_SMPolicyControl_Delete service operation ... using an HTTP POST request": the API's only
        # custom operation of that name, sent with the method the text gives.
        same = [op for op in operations if op.custom and op.custom.lower() == operation.lower()]
        if len(same) == 1 and any(same[0].method in METHOD_WORDS.findall(sentence) for sentence in sentences):
            add(same[0].method, same[0].path)
    return found


def unit_has_request(lines: list[str]) -> bool:
    """Whether a unit describes a request of its own: a numbered step that sends one, not one "as specified in" another clause."""
    return any(re.match(r"^\s*1[a-z]?\.", line) and METHOD_WORDS.search(line)
               and not re.search(r"as (?:specified|defined|described) in|[Ss]ame as step", line) for line in lines)


def notify_targets(operations: list[Operation], notes: list[NotificationRow], subscribe_ops: dict[str, list[Operation]],
                   text: str) -> list[Mapping]:
    """Where a notification goes when the clause names no URI variable: the callbacks of the operations the
    service's Subscribe maps to (the Subscribe operation the clause names, when the service has several), else
    the API's only callback, else its only notification in the spec's table."""
    found: list[Mapping] = []
    words = norm(text)
    named = [ops for name, ops in subscribe_ops.items() if norm(name) in words]
    chosen = named[0] if len(named) == 1 else next(iter(subscribe_ops.values())) if len(subscribe_ops) == 1 else []
    for op in chosen:
        for cb in op.callbacks:
            if Mapping(cb.method, cb.uri, True) not in found:
                found.append(Mapping(cb.method, cb.uri, True))
    if found:
        return found
    callbacks = {(cb.method, cb.uri) for op in operations for cb in op.callbacks}
    if len(callbacks) == 1:
        method, uri = next(iter(callbacks))
        return [Mapping(method, uri, True)]
    if not callbacks and len({(r.method, r.uri) for r in notes}) == 1:
        return [Mapping(notes[0].method, notes[0].uri, True)]
    return []


SUBSCRIPTION_URI = re.compile(r"URI (?:previously )?(?:received|returned|provided)[^.]*subscription", re.I)


def operation_clause(spec: SpecApis, clauses: dict[str, str], names: list[str], operation: str) -> str | None:
    """The stage-3 clause of a stage-2 operation: by heading, else the one operation clause whose text names
    "<service>_<operation>" (TS 29.510 describes Nnrf_NFDiscovery_Request under NFDiscover)."""
    if norm(operation) in clauses:
        return clauses[norm(operation)]
    # Stage 2 says SMContextStatusNotify where TS 29.502 says NotifySMContextStatus.
    turned = re.fullmatch(r"(\w+?)notify", norm(operation))
    if turned and "notify" + turned.group(1) in clauses:
        return clauses["notify" + turned.group(1)]
    full = [re.compile(rf"\b{re.escape(name)}_{re.escape(operation)}\b") for name in names]
    hits = set()
    for text, clause in spec.docs.lines:
        if not clause:
            continue
        for candidate in clauses.values():
            if (clause == candidate or clause.startswith(candidate + ".")) and any(p.search(text) for p in full):
                hits.add(candidate)
    return next(iter(hits)) if len(hits) == 1 else None


def map_operations(spec: SpecApis, names: list[str], stage2: list[str], operations: list[Operation],
                   api_clause: str | None, renamed: dict[str, str] | None = None) -> tuple[list[OperationMap], list[str]]:
    """`renamed` gives the stage-3 name of a stage-2 operation that stage 3 names differently (openapi.yaml stage3Names)."""
    renamed = renamed or {}
    clauses = service_operation_clauses(spec, names)
    rows = [r for r in spec.overview if api_clause is None or spec.clause_of(r.clause, api_clause)] or spec.overview
    notes = [r for r in spec.notifications if api_clause is None or spec.clause_of(r.clause, api_clause)] or spec.notifications
    results: dict[str, OperationMap | None] = {}
    # Subscribe first: Unsubscribe and ModifySubscription act on "the URI received during subscription creation".
    order = sorted(stage2, key=lambda n: 0 if re.fullmatch(r".*subscribe", n, re.I) and not re.match(r"un", n, re.I) else 1)
    created: list[str] = []
    subscribe_ops: dict[str, list[Operation]] = {}
    # Notifications last: they go to the URI the subscription gave.
    order = sorted(order, key=lambda n: 1 if re.search(r"notif", n, re.I) else 0)
    for name in order:
        clause = operation_clause(spec, clauses, names, renamed.get(name, name))
        if clause is None:
            results[name] = None
            continue
        notify = bool(re.search(r"notif", name, re.I))
        http: list[Mapping] = []
        units = clause_units(spec, clause)
        missed = 0
        for unit in units:
            unit_found = map_unit(unit, operations, rows, notes, notify, renamed.get(name, name))
            if not unit_found and unit_has_request(unit):
                missed += 1
            for mapping in unit_found:
                if mapping not in http:
                    http.append(mapping)
        text = " ".join(" ".join(u) for u in units)
        methods = set(METHOD_WORDS.findall(text))
        if not http:
            missed = 0
        if not http and notify:
            # The callback the OpenAPI file names after the operation: StatusNotify -> "statusNotification".
            stem = re.sub(r"notify$", "", norm(renamed.get(name, name)))
            for op in operations:
                for cb in op.callbacks:
                    mapping = Mapping(cb.method, cb.uri, True)
                    # "statusNotification-ismf" is the same notification sent to an I-SMF.
                    if len(stem) >= 4 and norm(cb.name.split("-")[0]) in (stem + "notification", stem + "notify") and mapping not in http:
                        http.append(mapping)
        if not http and notify:
            http = notify_targets(operations, notes, subscribe_ops, text)
        if not http and created and SUBSCRIPTION_URI.search(text):
            for method in methods:
                for op in operations:
                    if op.method == method and any(re.fullmatch(re.escape(shape(c)) + r"/\{\}", shape(op.path)) for c in created):
                        http.append(Mapping(method, op.path))
        if not http and len(methods) == 1 and not notify:
            # A clause that names a method but no resource, in an API with one operation of that method.
            method = next(iter(methods))
            only = [op for op in operations if op.method == method]
            if len(only) == 1:
                http.append(Mapping(method, only[0].path))
        if re.fullmatch(r".*subscribe", name, re.I) and not re.match(r"un", name, re.I):
            created += [m.path for m in http if m.method == "POST" and not m.callback]
            subscribe_ops[name] = [op for op in operations for m in http if not m.callback and op.method == m.method and op.path == m.path]
        results[name] = OperationMap(name, clause, http, missed) if http else None
    mapped = [results[n] for n in stage2 if results.get(n)]
    unmapped = [n for n in stage2 if not results.get(n)]
    return mapped, unmapped


# --------------------------------------------------------------------------
# Assembly


def flat(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace("\u201c", '"').replace("\u201d", '"').replace("\xa0", " ")).strip()


def clause_text(spec: SpecApis, clause: str) -> str:
    return flat(" ".join(t for t, c in spec.docs.lines if c and (c == clause or c.startswith(clause + "."))))


def check_evidence(entry: dict, specs: dict[str, SpecApis], service: str) -> None:
    for item in entry.get("evidence") or []:
        spec = specs.get(item["doc"])
        if spec is None:
            raise ValueError(f"openapi.yaml {service}: evidence cites {item['doc']}, which is not loaded")
        if flat(item["quote"]) not in clause_text(spec, item["clause"]):
            raise ValueError(f"openapi.yaml {service}: {item['doc']} §{item['clause']} does not contain {item['quote']!r}")


def check_file(entry: dict, specs: dict[str, SpecApis], service: str) -> None:
    spec = specs[entry["doc"]]
    if entry["file"] not in spec.files:
        raise ValueError(f"openapi.yaml {service}: {entry['doc']} ships no {entry['file']}")
    if spec.table:
        api_name = base_uri(spec.files[entry["file"]])[1]
        # Case-insensitive: TS 29.522 lists TS29522_NiddConfigurationTrigger.yaml for the zip's NIDDConfigurationTrigger.
        listed = {row.file.lower() for row in spec.table} | {row.api_name.lower() for row in spec.table}
        stem = entry["file"].removesuffix(".yaml").split("_", 1)[-1].lower()
        if entry["file"].lower() not in listed and (api_name or "").lower() not in listed and not any(stem in f for f in listed):
            raise ValueError(f"openapi.yaml {service}: {entry['file']} is not in the {entry['doc']} API table")


def spec_ref(spec: SpecApis, clause: str | None) -> dict:
    ref = {"doc": spec.doc, "version": spec.version}
    if clause:
        ref["clause"] = clause
    return ref


def api_entity(spec: SpecApis, choice: ApiChoice, operations: list[Operation]) -> dict:
    api = spec.files[choice.file]
    url, name, version = base_uri(api)
    info = api.doc.get("info") or {}
    notes = [r for r in spec.notifications if choice.clause is None or spec.clause_of(r.clause, choice.clause)]
    return {
        "name": name,
        "version": version,
        "baseUri": url,
        "title": str(info.get("title") or ""),
        "apiVersion": str(info.get("version") or ""),
        "file": choice.file,
        "fileVersion": external_doc_version(api),
        "spec": spec_ref(spec, choice.clause),
        "annex": choice.annex,
        "operations": [
            {
                "method": op.method,
                "path": op.path,
                "operationId": op.operation_id,
                "summary": op.summary,
                "success": op.success,
                "request": op.request,
                "response": op.response,
                "custom": op.custom,
                "parameters": op.parameters,
                "requestBodies": op.request_bodies,
                "requestRequired": op.request_required,
                "responses": op.responses,
                "callbacks": [
                    {"name": cb.name, "method": cb.method, "uri": cb.uri, "request": cb.request,
                     "requestBodies": cb.request_bodies, "responses": cb.responses}
                    for cb in op.callbacks
                ],
            }
            for op in operations
        ],
        "notifications": [{"name": r.name, "method": r.method, "uri": r.uri, "custom": r.custom} for r in notes],
    }


@dataclass
class ServiceApis:
    apis: list[dict]
    operations: list[dict]
    unmapped: list[str]
    note: str | None
    log: list[str]
    # Stage-2 operations another service's operation implements: name -> "Nsmf_EventExposure.Notify".
    borrowed: dict[str, str] = field(default_factory=dict)


def service_apis(service: dict, names: list[str], stage3_doc: str | None, specs: dict[str, SpecApis],
                 curated: list[dict] | None, renamed: dict[str, dict] | None = None,
                 pool: SchemaPool | None = None) -> ServiceApis:
    """The `apis`, `operations` (with their HTTP mappings), and `unmapped` fields of one service entity.

    `renamed` is the service's openapi.yaml stage3Names entry: stage-2 operation -> {name, evidence}."""
    stage3_names: dict[str, str] = {}
    for op_name, entry in (renamed or {}).items():
        if op_name not in {op["name"] for op in service["operations"]}:
            raise ValueError(f"openapi.yaml stage3Names {service['name']}: no stage-2 operation {op_name}")
        check_evidence({"evidence": entry["evidence"]}, specs, service["name"])
        stage3_names[op_name] = entry["name"]
    log: list[str] = []
    choices: list[tuple[SpecApis, ApiChoice]] = []
    borrowed: dict[str, str] = {}
    if curated:
        for entry in curated:
            check_evidence(entry, specs, service["name"])
            check_file(entry, specs, service["name"])
            spec = specs[entry["doc"]]
            row = next((r for r in spec.table if r.file == entry["file"]), None)
            api_name = base_uri(spec.files[entry["file"]])[1]
            clause = (row.clause if row else None) or api_clause_for(spec, api_name)
            evidence = "; ".join(f"{e['doc']} §{e['clause']}" for e in entry.get("evidence") or [])
            choices.append((spec, ApiChoice(entry["file"], clause, row.annex if row else None, f"openapi.yaml ({evidence})")))
            borrowed.update(entry.get("operations") or {})
    elif stage3_doc and stage3_doc in specs:
        spec = specs[stage3_doc]
        choice = choose_api(spec, names)
        if choice:
            if choice.clause is None:
                choice.clause = api_clause_for(spec, base_uri(spec.files[choice.file])[1])
            choices.append((spec, choice))
    if not choices:
        note = (f"{stage3_doc} V{specs[stage3_doc].version} ships no OpenAPI file for this service" if stage3_doc in specs
                else "no stage-3 spec defines this service" if stage3_doc is None else f"{stage3_doc} is not loaded")
        return ServiceApis([], [dict(op, http=[], stage3=None, missed=0, via=None) for op in service["operations"]],
                           [op["name"] for op in service["operations"]], note, [f"{service['name']}: {note}"])
    apis: list[dict] = []
    http_of: dict[str, list[dict]] = {}
    clause_of: dict[str, dict] = {}
    missed_of: dict[str, int] = {}
    for spec, choice in choices:
        operations = read_operations(spec.files[choice.file], pool)
        mark_custom(operations, spec, choice.clause)
        entity = api_entity(spec, choice, operations)
        apis.append(entity)
        key = entity["name"] or entity["file"]
        mapped, _ = map_operations(spec, names, [op["name"] for op in service["operations"]], operations, choice.clause,
                                   stage3_names)
        for m in mapped:
            http_of.setdefault(m.name, []).extend(
                {"api": key, "method": x.method, "path": x.path, "callback": x.callback} for x in m.http)
            clause_of.setdefault(m.name, spec_ref(spec, m.clause))
            missed_of[m.name] = missed_of.get(m.name, 0) + m.missed
        log.append(f"{service['name']}: {choice.file} ({choice.evidence}), {len(operations)} operations, "
                   f"{sum(1 for o in operations if o.custom)} custom")
    out_ops = []
    for op in service["operations"]:
        out_ops.append(dict(op, http=http_of.get(op["name"], []), stage3=clause_of.get(op["name"]), missed=missed_of.get(op["name"], 0), via=None))
    unmapped = [op["name"] for op in out_ops if not op["http"] and op["name"] not in borrowed]
    return ServiceApis(apis, out_ops, unmapped, None, log, borrowed)

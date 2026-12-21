"""The HTTP APIs of the 5GC SBI services, from the OpenAPI files of the 3GPP forge repository all/5G_APIs.

The files are read from the 5G_APIs checkout tools/api-docs/build.sh makes, at the release and commit
api-docs/specs.jsonl.br is built from, so the lookup data and the API docs page describe the same files.
For every service this reads, from its OpenAPI files: the API's name, version, and base URI, and every
path and method with its operationId, summary, success status codes, parameters, request and response
bodies, every response status, and callbacks, and the schemas they reach.

What the OpenAPI files do not say comes from data/curated/sbi.yaml: which files implement each service,
the stage-3 clause of each API, which methods are custom operations (TS 29.501 §4.4.1), which method and
path each stage-2 operation uses, and the notifications a stage-3 spec lists but the files do not declare
as callbacks. The build fails when that file names an operation, a callback, or a file the release lacks.
"""

from __future__ import annotations

import re
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path

import yaml

METHODS = ("get", "put", "post", "patch", "delete", "head", "options")


def clean(text: str) -> str:
    return re.sub(r"[ \t]+", " ", text.replace("\xa0", " ").replace("\u2011", "-")).strip()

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
                raise ValueError(f"{self.file}: path item points into {file}, which the 5G_APIs checkout lacks")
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
    tag: str | None = None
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
                                 tag=str(op["tags"][0]) if op.get("tags") else None,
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
# The 5G_APIs checkout and data/curated/sbi.yaml


def spec_of(file: str) -> str | None:
    """The spec an OpenAPI file belongs to, from its name: "TS29571_CommonData.yaml" is "TS 29.571"."""
    match = re.match(r"TS(\d{2})(\d{3})_", file)
    return f"TS {match.group(1)}.{match.group(2)}" if match else None


def load_files(directory: Path) -> dict[str, OpenApi]:
    """Every OpenAPI file in a directory, by file name, each able to follow references into the others."""
    loader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
    files: dict[str, OpenApi] = {}
    for path in sorted(directory.glob("*.yaml")):
        doc = yaml.load(path.read_text("utf-8"), Loader=loader)
        files[path.name] = OpenApi(path.name, doc if isinstance(doc, dict) else {})
    for api in files.values():
        api.externals = files
    return files


def file_sources(files: dict[str, OpenApi]) -> dict[str, dict]:
    """The spec and version each file is part of, the version being the one its externalDocs names."""
    out: dict[str, dict] = {}
    for name, api in files.items():
        doc = spec_of(name)
        if doc:
            out[name] = {"doc": doc, "version": external_doc_version(api) or ""}
    return out


def api_entity(api: OpenApi, curated: dict, operations: list[Operation]) -> dict:
    url, name, version = base_uri(api)
    info = api.doc.get("info") or {}
    file_version = external_doc_version(api)
    spec: dict = {"doc": spec_of(api.file)}
    if file_version:
        spec["version"] = file_version
    if curated.get("clause"):
        spec["clause"] = str(curated["clause"])
    return {
        "name": name,
        "version": version,
        "baseUri": url,
        "title": str(info.get("title") or ""),
        "apiVersion": str(info.get("version") or ""),
        "file": api.file,
        "fileVersion": file_version,
        "spec": spec,
        "annex": curated.get("annex"),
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
                "tag": op.tag,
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
        "notifications": [dict(note) for note in curated.get("notifications") or []],
    }


@dataclass
class ServiceApis:
    apis: list[dict]
    operations: list[dict]
    unmapped: list[str]
    note: str | None


def service_apis(service: dict, curated: dict | None, files: dict[str, OpenApi], pool: SchemaPool) -> ServiceApis:
    """The `apis`, `operations` (with their HTTP mappings), and `unmapped` fields of one service entity.

    `curated` is the service's data/curated/sbi.yaml entry. Every custom operation, mapped request, and
    callback it names must be in the file it names, or the build stops."""
    where = f"sbi.yaml {service['name']}"
    curated = curated or {}
    stage2 = {op["name"] for op in service["operations"]}
    unknown = sorted(set(curated.get("operations") or {}) - stage2)
    if unknown:
        raise ValueError(f"{where}: no stage-2 operation {', '.join(unknown)}")
    apis: list[dict] = []
    for entry in curated.get("apis") or []:
        api = files.get(entry["file"])
        if api is None:
            raise ValueError(f"{where}: {entry['file']} is not in the 5G_APIs checkout")
        operations = read_operations(api, pool)
        by_key = {f"{op.method} {op.path}": op for op in operations}
        for key, custom in (entry.get("custom") or {}).items():
            if key not in by_key:
                raise ValueError(f"{where}: custom operation {key} is not in {entry['file']}")
            by_key[key].custom = custom
        apis.append(api_entity(api, entry, operations))
    by_api = {api["name"] or api["file"]: api for api in apis}
    out_ops: list[dict] = []
    for op in service["operations"]:
        mapping = (curated.get("operations") or {}).get(op["name"]) or {}
        http = [dict(h, callback=bool(h.get("callback"))) for h in mapping.get("http") or []]
        for h in http:
            api = by_api.get(h["api"])
            if api is None and not mapping.get("via"):
                raise ValueError(f"{where} {op['name']}: names API {h['api']}, which the service does not have")
            if api is None:
                continue
            if h["callback"]:
                known = any(cb["method"] == h["method"] and cb["uri"] == h["path"] for o in api["operations"] for cb in o["callbacks"]) \
                    or any(n["method"] == h["method"] and n["uri"] == h["path"] for n in api["notifications"])
            else:
                known = any(o["method"] == h["method"] and o["path"] == h["path"] for o in api["operations"])
            if not known:
                raise ValueError(f"{where} {op['name']}: {h['method']} {h['path']} is not in {api['file']}")
        out_ops.append(dict(op, http=http, stage3=mapping.get("stage3"), missed=int(mapping.get("missed") or 0),
                            via=mapping.get("via")))
    unmapped = [op["name"] for op in out_ops if not op["http"] and not op["via"]]
    return ServiceApis(apis, out_ops, unmapped, curated.get("note") if not apis else None)

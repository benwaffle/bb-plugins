import type { Dataset } from "./dataset";
import { normalize } from "./search";
import { parameterLines, parameterNames, requestBodyLines, responseLines, responseSummary, SCHEMA_BRIEF, SCHEMA_FULL, schemasNamed, type SchemaOptions } from "./schema";
import type { ApiBody, ApiOperation, Components, OperationHttp, ServiceApi, ServiceEntity } from "./types";

/** How many API rows a service prints before "… N more". */
export const API_ROW_LIMIT = 40;

/** How many matching operations a lookup prints in full; more print as table rows. */
export const DETAIL_MATCH_LIMIT = 4;

const METHODS = ["GET", "PUT", "POST", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

/** One HTTP operation of an SBI service's API, with the stage-2 operations it carries. */
export interface ApiRow {
  service: ServiceEntity;
  api: ServiceApi;
  operation: ApiOperation;
  /** Stage-2 operation names whose mapping includes this method and path. */
  stage2: string[];
}

/** A callback the producer sends, with the stage-2 operations that map to it. */
export interface CallbackRow {
  api: ServiceApi;
  method: string;
  uri: string;
  /** The operation whose request gives the callback URI, when the OpenAPI file declares it. */
  from: ApiOperation | null;
  name: string | null;
  request: string[];
  stage2: string[];
}

const apiKey = (api: ServiceApi) => api.name ?? api.file;

function stage2For(service: ServiceEntity, api: ServiceApi, method: string, path: string, callback: boolean): string[] {
  const matches = (http: OperationHttp) =>
    http.api === apiKey(api) && http.method === method && http.path === path && http.callback === callback;
  return service.operations.filter((operation) => operation.http.some(matches)).map((operation) => operation.name);
}

/** The API's operations in file order, each with the stage-2 operations it carries. */
export function apiRows(service: ServiceEntity, api: ServiceApi): ApiRow[] {
  return api.operations.map((operation) => ({
    service,
    api,
    operation,
    stage2: stage2For(service, api, operation.method, operation.path, false),
  }));
}

/** The callbacks the OpenAPI file declares, then mapped notifications it does not declare, once each. */
export function callbackRows(service: ServiceEntity, api: ServiceApi): CallbackRow[] {
  const rows: CallbackRow[] = [];
  const seen = new Set<string>();
  for (const operation of api.operations) {
    for (const callback of operation.callbacks) {
      const key = `${callback.method} ${callback.uri}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        api,
        method: callback.method,
        uri: callback.uri,
        from: operation,
        name: callback.name,
        request: callback.request,
        stage2: stage2For(service, api, callback.method, callback.uri, true),
      });
    }
  }
  for (const operation of service.operations) {
    for (const http of operation.http) {
      const key = `${http.method} ${http.path}`;
      if (!http.callback || http.api !== apiKey(api) || seen.has(key)) continue;
      seen.add(key);
      rows.push({ api, method: http.method, uri: http.path, from: null, name: null, request: [], stage2: stage2For(service, api, http.method, http.path, true) });
    }
  }
  return rows;
}

/** A path with its variables blanked, so "/{supi}/nssai" and "/{ueId}/nssai" compare equal. */
export function pathShape(path: string): string {
  return path.replace(/\{[^}]*\}/g, "{}").replace(/\/+$/, "").toLowerCase();
}

/** "GET /{supi}/nssai". */
export function methodPath(row: { method: string; path: string }): string {
  return `${row.method} ${row.path}`;
}

/** The absolute URI template: "{apiRoot}/nudm-sdm/v2/{supi}/nssai". */
export function fullUri(api: ServiceApi, path: string): string {
  return `${api.baseUri}${path}`;
}

function* allApiRows(dataset: Dataset): Generator<ApiRow> {
  for (const entity of dataset.byId.values()) {
    if (entity.kind !== "svc") continue;
    for (const api of entity.apis) yield* apiRows(entity, api);
  }
}

/** The service a name or alias names, matching loosely: "Nudm_SDM", "nudm sdm". */
function serviceNamed(dataset: Dataset, name: string): ServiceEntity | null {
  const wanted = normalize(name);
  if (!wanted) return null;
  for (const entity of dataset.byId.values()) {
    if (entity.kind === "svc" && [entity.name, ...entity.aliases].some((n) => normalize(n) === wanted)) return entity;
  }
  return null;
}

/** The APIs an apiName or service name names: "nudm-sdm", "Nudm_SDM". */
function apisNamed(dataset: Dataset, name: string): { service: ServiceEntity; api: ServiceApi }[] {
  const wanted = normalize(name);
  const out: { service: ServiceEntity; api: ServiceApi }[] = [];
  for (const entity of dataset.byId.values()) {
    if (entity.kind !== "svc") continue;
    const serviceMatch = [entity.name, ...entity.aliases].some((n) => normalize(n) === wanted);
    for (const api of entity.apis) {
      if (serviceMatch || (api.name !== null && normalize(api.name) === wanted)) out.push({ service: entity, api });
    }
  }
  return out;
}

export type OperationMatch =
  /** An HTTP operation: by operationId, path, or "METHOD path". */
  | { kind: "http"; rows: ApiRow[]; how: string }
  /** A stage-2 operation by its full name: "Nudm_SDM_Get". */
  | { kind: "stage2"; service: ServiceEntity; operation: ServiceEntity["operations"][number] }
  /** The schemas of that name in the APIs' OpenAPI files: "SmContextCreateData". */
  | { kind: "schema"; keys: string[]; name: string };

/**
 * The SBI operations a query names, or null when it names none:
 *   - a stage-2 operation's full name: "Nudm_SDM_Get", "Nsmf_PDUSession_CreateSMContext";
 *   - an operationId: "GetNSSAI", "PostSmContexts";
 *   - a schema name, when no operationId has it and `schemas` allows it: "SmContextCreateData", "Snssai";
 *   - a path or URI, optionally after a method and an API or service name: "/sm-contexts",
 *     "POST /sm-contexts/{smContextRef}/modify", "nudm-sdm /{supi}/nssai", "{apiRoot}/nnrf-disc/v1/nf-instances".
 */
export function matchOperations(dataset: Dataset, query: string, serviceFilter: (service: ServiceEntity) => boolean = () => true, schemas = true): OperationMatch | null {
  const text = query.trim();
  const stage2 = /^(N[A-Za-z0-9]+(?:-[a-z]+)?_[A-Za-z0-9-]+?)_([A-Za-z0-9]+)$/.exec(text);
  if (stage2?.[1] && stage2[2]) {
    for (let cut = text.lastIndexOf("_"); cut > 0; cut = text.lastIndexOf("_", cut - 1)) {
      const service = serviceNamed(dataset, text.slice(0, cut));
      const name = normalize(text.slice(cut + 1));
      const operation = service?.operations.find((op) => normalize(op.name) === name);
      if (service && operation && serviceFilter(service)) return { kind: "stage2", service, operation };
    }
  }
  let words = text.split(/\s+/).filter(Boolean);
  let method: string | null = null;
  const first = words[0]?.toUpperCase();
  if (words.length > 1 && first && (METHODS as readonly string[]).includes(first)) {
    method = first;
    words = words.slice(1);
  }
  const pathIndex = words.findIndex((word) => word.includes("/"));
  if (pathIndex >= 0) {
    let path = words[pathIndex] ?? "";
    let scope = words.filter((_, index) => index !== pathIndex).join(" ");
    // "{apiRoot}/nudm-sdm/v2/{supi}/nssai" or "/nudm-sdm/v2/{supi}/nssai": the API from the URI.
    const absolute = /^(?:\{apiRoot\}|https?:\/\/[^/]+)?\/([a-z0-9-]+)\/v\d+(\/.*)?$/i.exec(path);
    if (absolute?.[1] && apisNamed(dataset, absolute[1]).length > 0) {
      scope = absolute[1];
      path = absolute[2] ?? "";
    }
    const scoped = scope ? apisNamed(dataset, scope) : null;
    if (scoped !== null && scoped.length === 0) return null;
    const wanted = pathShape(path);
    const rows: ApiRow[] = [];
    const sources = scoped ? scoped.flatMap(({ service, api }) => apiRows(service, api)) : [...allApiRows(dataset)];
    for (const row of sources) {
      if (!serviceFilter(row.service)) continue;
      if (method && row.operation.method !== method) continue;
      const shape = pathShape(row.operation.path);
      if (wanted === "" ? true : shape === wanted || shape.includes(wanted)) rows.push(row);
    }
    // An exact path beats paths that only contain it.
    const exact = rows.filter((row) => pathShape(row.operation.path) === wanted);
    const chosen = exact.length > 0 && wanted !== "" ? exact : rows;
    return chosen.length > 0 ? { kind: "http", rows: chosen, how: method ? `${method} ${path || "/"}` : path || "/" } : null;
  }
  if (words.length !== 1 || method !== null) return null;
  const id = normalize(words[0] ?? "");
  if (id.length < 4) return null;
  const rows = [...allApiRows(dataset)].filter(
    (row) => serviceFilter(row.service) && row.operation.operationId !== null && normalize(row.operation.operationId) === id,
  );
  if (rows.length > 0) return { kind: "http", rows, how: `operationId ${words[0]}` };
  const keys = schemas ? schemasNamed(dataset.components, words[0] ?? "") : [];
  return keys.length > 0 ? { kind: "schema", keys, name: words[0] ?? "" } : null;
}

const refsOf = (bodies: readonly ApiBody[] | undefined) => bodies?.flatMap((body) => body.refs ?? []) ?? [];

/** The operations whose parameters, request bodies, or responses (shared ones included) name the schema. */
export function operationsUsing(dataset: Dataset, key: string): ApiRow[] {
  const sharedUsing = new Set(
    Object.entries(dataset.components.responses)
      .filter(([, response]) => refsOf(response.bodies).includes(key))
      .map(([ref]) => ref),
  );
  return [...allApiRows(dataset)].filter(({ operation }) => {
    const refs = [
      ...operation.parameters.flatMap((parameter) => parameter.refs ?? []),
      ...refsOf(operation.requestBodies),
      ...operation.responses.flatMap((response) => (response.ref ? (sharedUsing.has(response.ref) ? [key] : []) : refsOf(response.bodies))),
    ];
    return refs.includes(key);
  });
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

function bodies(labels: readonly string[]): string {
  return labels.length > 0 ? labels.join(" | ") : "none";
}

/**
 * A markdown table of API rows: method, path, stage-2 operation, summary; with `service`, the API and
 * service too; with `detail`, the operationId, query and header parameters, request body, and every
 * response status with its body instead of the summary.
 */
export function apiTable(rows: readonly ApiRow[], components: Components, options: { service?: boolean; detail?: boolean } = {}): string[] {
  const columns = ["Method", "Path", ...(options.service ? ["API"] : []), "Operation", ...(options.detail ? ["operationId", "Params", "Request", "Responses"] : ["Summary"])];
  const lines = [`| ${columns.join(" | ")} |`, `|${columns.map(() => "---").join("|")}|`];
  for (const row of rows) {
    const path = row.operation.custom ? `\`${row.operation.path}\` (custom)` : `\`${row.operation.path}\``;
    const cells = [row.operation.method, path];
    if (options.service) cells.push(`${row.api.name ?? row.api.file} (${row.service.name})`);
    cells.push(row.stage2.length > 0 ? row.stage2.join(", ") : "–");
    if (options.detail) {
      cells.push(row.operation.operationId ?? "–", cell(parameterNames(row.operation)), cell(bodies(row.operation.request)), cell(responseSummary(components, row.operation.responses)));
    } else {
      cells.push(cell(row.operation.summary ?? row.operation.operationId ?? ""));
    }
    lines.push(`| ${cells.join(" | ")} |`);
  }
  return lines;
}

/** One HTTP operation in full: URI, operationId, parameters, request body, every response, callbacks, and the stage-2 operations it carries. */
export function operationDetail(row: ApiRow, components: Components, detail = false): string[] {
  const { api, operation } = row;
  const options: SchemaOptions = detail ? SCHEMA_FULL : SCHEMA_BRIEF;
  const lines = [`### ${operation.method} ${fullUri(api, operation.path)}`];
  lines.push(`Service: ${row.service.name}; API ${api.name ?? api.file} ${api.version ?? ""} (${api.file}, ${api.spec.doc} V${api.spec.version})`.replace(/\s+\(/, " ("));
  if (operation.operationId) lines.push(`operationId: ${operation.operationId}`);
  if (operation.summary) lines.push(`Summary: ${operation.summary}`);
  if (operation.custom) lines.push(`Custom operation: ${operation.custom} (RPC-style ${operation.method} on the resource, TS 29.501 §4.6.1.2)`);
  lines.push(operation.parameters.length > 0 ? "Parameters:" : "Parameters: none", ...parameterLines(components, operation, detail ? Infinity : 40));
  lines.push(...requestBodyLines(components, operation.requestBodies, operation.requestRequired, options));
  lines.push(...responseLines(components, operation.responses, options));
  for (const callback of operation.callbacks) {
    lines.push(`Callback ${callback.name}: ${callback.method} ${callback.uri}, body ${bodies(callback.request)}; responses ${responseSummary(components, callback.responses)}`);
  }
  lines.push(`Stage-2 operation: ${row.stage2.length > 0 ? row.stage2.map((name) => `${row.service.name}_${name}`).join(", ") : "none mapped"}`);
  return lines;
}

/** The stage-2 operations a service lists with how each maps to HTTP, for detail output. */
export function stage2Lines(service: ServiceEntity, specLabel: (ref: NonNullable<ServiceEntity["operations"][number]["stage3"]>) => string): string[] {
  return service.operations.map((operation) => {
    const http = operation.http.map((h) => `${h.method} ${h.path}${h.callback ? " (callback)" : ""}`).join("; ");
    const source = operation.via ? ` via ${operation.via.replace(/^svc\//, "")}` : operation.stage3 ? ` (${specLabel(operation.stage3)})` : "";
    const partial = operation.missed > 0 ? " — mapping may be incomplete" : "";
    return `- ${operation.name}: ${http || "not mapped"}${source}${partial}`;
  });
}

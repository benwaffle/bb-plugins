import type { ApiBody, ApiHeader, ApiOperation, ApiParameter, ApiResponse, Components, SchemaDef, SchemaLimits, SchemaProp } from "./types";

/** Longest list of enum values printed inline before "… N more". */
const ENUM_INLINE = 40;

/** The name of a schema key: "TS29571_CommonData.yaml#Snssai" -> "Snssai". */
export function schemaName(key: string): string {
  return key.slice(key.indexOf("#") + 1);
}

/** The OpenAPI file of a schema key. */
export function schemaFile(key: string): string {
  return key.slice(0, key.indexOf("#"));
}

/** The schema keys whose name is `name`, matched case-insensitively; inline objects ("X/prop") are not named. */
export function schemasNamed(components: Components, name: string): string[] {
  const wanted = name.toLowerCase();
  return Object.keys(components.schemas).filter((key) => {
    const own = schemaName(key);
    return !own.includes("/") && own.toLowerCase() === wanted;
  });
}

/** "minimum 0, maximum 255, pattern ^[A-Fa-f0-9]{6}$". */
export function limitsText(limits: SchemaLimits | undefined): string {
  if (!limits) return "";
  return Object.entries(limits)
    .map(([key, value]) => `${key} ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(", ");
}

function valuesText(values: readonly string[], open = false): string {
  const shown = values.slice(0, ENUM_INLINE).join(" | ");
  const rest = values.length > ENUM_INLINE ? ` | … ${values.length - ENUM_INLINE} more` : "";
  return `${shown}${rest}${open ? " | (other strings)" : ""}`;
}

/** The enum values a property or parameter has, directly or through the single schema its type names. */
function effectiveValues(components: Components, item: { values?: string[]; refs?: string[] }): { values: string[]; open: boolean } | null {
  if (item.values) return { values: item.values, open: false };
  const only = item.refs?.length === 1 ? components.schemas[item.refs[0] ?? ""] : undefined;
  return only?.values ? { values: only.values, open: only.open === true } : null;
}

function effectiveLimits(components: Components, item: { limits?: SchemaLimits; refs?: string[] }): SchemaLimits | undefined {
  if (item.limits) return item.limits;
  const only = item.refs?.length === 1 ? components.schemas[item.refs[0] ?? ""] : undefined;
  return only?.kind === "scalar" ? only.limits : undefined;
}

const clip = (text: string, limit = 200) => (text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text);

/** "type [enum values] [limits]" for a property or parameter. */
function typeText(components: Components, item: { type: string; values?: string[]; refs?: string[]; limits?: SchemaLimits }): string {
  const parts = [item.type];
  const enumeration = effectiveValues(components, item);
  if (enumeration) parts.push(`(${valuesText(enumeration.values, enumeration.open)})`);
  const limits = limitsText(effectiveLimits(components, item));
  if (limits) parts.push(`[${limits}]`);
  return parts.join(" ");
}

/** "- supi: Supi, required [pattern …] — Identifier of the UE" */
function propLine(components: Components, prop: SchemaProp, indent: string): string {
  const flags = [prop.required ? "required" : null, prop.nullable ? "nullable" : null].filter(Boolean).join(", ");
  const text = `${indent}- ${prop.name}: ${typeText(components, prop)}${flags ? `, ${flags}` : ""}`;
  return prop.description ? `${text} — ${clip(prop.description)}` : text;
}

export interface SchemaOptions {
  /** How many levels of object-typed properties to open: 0 lists only the schema's own attributes. */
  depth: number;
  /** Stop after this many lines and say how many more there are. */
  maxLines: number;
}

export const SCHEMA_BRIEF: SchemaOptions = { depth: 1, maxLines: 60 };
export const SCHEMA_FULL: SchemaOptions = { depth: 3, maxLines: 400 };

/** A schema's header line: "SmContextCreateData (TS 29.502 V18.12.0, TS29502_Nsmf_PDUSession.yaml): object". */
function schemaHeader(components: Components, key: string, def: SchemaDef): string {
  const file = schemaFile(key);
  const origin = components.files[file];
  const where = origin ? `${origin.doc} V${origin.version}, ${file}` : file;
  const kind = def.kind === "enum" ? `enum of ${def.type}` : def.kind === "alt" && def.combine ? `${def.combine} of ${def.of?.join(" | ") ?? ""}` : def.type;
  return `${schemaName(key)} (${where}): ${kind}${def.nullable ? ", nullable" : ""}`;
}

/** The attributes of one schema, then of the object schemas those attributes name, down to `options.depth`. */
export function schemaLines(components: Components, key: string, options: SchemaOptions = SCHEMA_BRIEF): string[] {
  const out: string[] = [];
  let omitted = 0;
  // A schema opened once is not opened again below it: the name points back at the first.
  const opened = new Set<string>();
  const push = (line: string) => {
    if (out.length < options.maxLines) out.push(line);
    else omitted++;
  };
  const visit = (current: string, level: number, indent: string, seen: readonly string[]) => {
    const def = components.schemas[current];
    if (!def) {
      push(`${indent}${schemaName(current)} (not in this reference)`);
      return;
    }
    opened.add(current);
    push(`${indent}${schemaHeader(components, current, def)}`);
    if (def.description) push(`${indent}  ${clip(def.description, 300)}`);
    const limits = limitsText(def.limits);
    if (limits) push(`${indent}  ${limits}`);
    if (def.values) push(`${indent}  values: ${valuesText(def.values, def.open === true)}`);
    if (def.kind === "array" || def.kind === "map") {
      for (const ref of def.refs ?? []) {
        if (level < options.depth && !seen.includes(ref)) visit(ref, level + 1, `${indent}  `, [...seen, current]);
      }
    }
    for (const prop of def.props ?? []) {
      push(propLine(components, prop, `${indent}  `));
      for (const ref of prop.refs ?? []) {
        const target = components.schemas[ref];
        if (level >= options.depth || opened.has(ref) || seen.includes(ref) || ref === current || !target || (target.kind !== "object" && target.kind !== "alt")) continue;
        visit(ref, level + 1, `${indent}    `, [...seen, current]);
      }
    }
    if (def.required?.length) push(`${indent}  required, defined elsewhere: ${def.required.join(", ")}`);
    if (def.kind === "alt" && !def.props?.length && def.refs?.length) {
      for (const ref of def.refs) push(`${indent}  - ${schemaName(ref)}`);
    }
  };
  visit(key, 0, "", []);
  if (omitted > 0) out.push(`… ${omitted} more lines; ask for detail or look up a nested schema by name.`);
  return out;
}

/** A shared response resolved through the pool; the status stays the operation's own. */
export function resolveResponse(components: Components, response: ApiResponse): ApiResponse {
  if (!response.ref) return response;
  const shared = components.responses[response.ref];
  return { status: response.status, ref: response.ref, ...shared };
}

export function bodyText(body: ApiBody): string {
  return body.label.startsWith(body.media) ? body.label : `${body.label} (${body.media})`;
}

function headerText(header: ApiHeader): string {
  return `${header.name}: ${header.type}${header.required ? ", required" : ""}${header.description ? ` — ${clip(header.description, 120)}` : ""}`;
}

/** Responses with the same description and bodies grouped: "400, 404, 500: ProblemDetails (application/problem+json)". */
export function responseGroups(components: Components, responses: readonly ApiResponse[], byDescription = false): { statuses: string[]; response: ApiResponse }[] {
  const groups: { statuses: string[]; response: ApiResponse; key: string }[] = [];
  for (const response of responses) {
    const resolved = resolveResponse(components, response);
    const key = JSON.stringify([byDescription ? resolved.description : null, resolved.bodies?.map((body) => [body.media, body.label]) ?? [], resolved.headers ?? []]);
    const group = groups.find((candidate) => candidate.key === key && !candidate.response.headers?.length);
    if (group) group.statuses.push(response.status);
    else groups.push({ statuses: [response.status], response: resolved, key });
  }
  return groups.map(({ statuses, response }) => ({ statuses, response }));
}

/** One line per response group, for the table column: "200: Nssai; 400, 404: ProblemDetails". */
export function responseSummary(components: Components, responses: readonly ApiResponse[]): string {
  if (responses.length === 0) return "none";
  return responseGroups(components, responses)
    .map(({ statuses, response }) => {
      const bodies = response.bodies?.length ? response.bodies.map((body) => body.label).join(" | ") : "no body";
      return `${statuses.join(", ")}: ${bodies}`;
    })
    .join("; ");
}

/** "- plmn-id (query, optional): PlmnIdNid [application/json] — serving PLMN ID or SNPN ID". */
export function parameterLine(components: Components, parameter: ApiParameter): string {
  const text = `- ${parameter.name} (${parameter.in}, ${parameter.required ? "required" : "optional"}): ${typeText(components, parameter)}${parameter.media ? ` as ${parameter.media}` : ""}`;
  return parameter.description ? `${text} — ${clip(parameter.description)}` : text;
}

/** The parameters of an operation, grouped path, query, header; at most `limit`, the rest counted. */
export function parameterLines(components: Components, operation: Pick<ApiOperation, "parameters">, limit = Infinity): string[] {
  const order = ["path", "query", "header", "cookie"];
  const sorted = [...operation.parameters].sort((a, b) => order.indexOf(a.in) - order.indexOf(b.in));
  const lines = sorted.slice(0, limit).map((parameter) => parameterLine(components, parameter));
  if (sorted.length > limit) lines.push(`… ${sorted.length - limit} more parameters; ask for detail.`);
  return lines;
}

/** The non-path parameter names: "supported-features, plmn-id, If-None-Match (+3)". */
export function parameterNames(operation: Pick<ApiOperation, "parameters">, limit = 6): string {
  const names = operation.parameters.filter((parameter) => parameter.in !== "path").map((parameter) => parameter.name);
  if (names.length === 0) return "none";
  return names.length > limit ? `${names.slice(0, limit).join(", ")} (+${names.length - limit})` : names.join(", ");
}

/** The request body or bodies, each followed by its schema attributes. */
export function requestBodyLines(components: Components, bodies: readonly ApiBody[], required: boolean, options: SchemaOptions): string[] {
  if (bodies.length === 0) return ["Request body: none"];
  const lines = [`Request body${required ? " (required)" : ""}:`];
  for (const body of bodies) {
    lines.push(`- ${bodyText(body)}`);
    for (const ref of body.refs ?? []) lines.push(...schemaLines(components, ref, options).map((line) => `    ${line}`));
  }
  return lines;
}

/** Every response status: description, bodies with their schema attributes, headers. */
export function responseLines(components: Components, responses: readonly ApiResponse[], options: SchemaOptions): string[] {
  if (responses.length === 0) return ["Responses: none declared"];
  const lines = ["Responses:"];
  for (const { statuses, response } of responseGroups(components, responses, true)) {
    lines.push(`- ${statuses.join(", ")}${response.description ? ` ${response.description}` : ""}`);
    for (const body of response.bodies ?? []) {
      lines.push(`    body: ${bodyText(body)}`);
      // The 2xx bodies carry the data; error bodies print their name and, in detail, their attributes.
      if (statuses.some((status) => status.startsWith("2")) || options.depth > 0) {
        for (const ref of body.refs ?? []) lines.push(...schemaLines(components, ref, options).map((line) => `      ${line}`));
      }
    }
    for (const header of response.headers ?? []) lines.push(`    header ${headerText(header)}`);
  }
  return lines;
}

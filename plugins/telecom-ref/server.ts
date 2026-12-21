import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { rpcContract } from "./contract";
import { bundledDataset, entityKind, GTP_VERSIONS, KINDS, type Dataset } from "./dataset";
import { docsStore } from "./docs-archive";
import { DIAGRAMS, diagramById, diagramRefsText, diagramText, roamingRoles } from "./diagrams";
import { resolveResponse, schemaLines, SCHEMA_BRIEF, SCHEMA_FULL } from "./schema";
import { API_ROW_LIMIT, apiRows, apiTable, DETAIL_MATCH_LIMIT, matchOperations, operationDetail, operationsUsing, type OperationMatch } from "./api";
import { formatEntity, formatHit, specLabel } from "./format";
import { normalize, resolve, search, type SearchFilters } from "./search";
import type { Entity, EntityKind, ServiceEntity } from "./types";

export const TOOL_NAME = "telecom_ref_lookup";
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;

const kindSchema = z.enum(KINDS as [EntityKind, ...EntityKind[]]);

export const lookupParameters = z.object({
  query: z
    .string()
    .min(1)
    .max(200)
    .describe(
      'An abbreviation, name, code, or entity id: "ULR", "Subscription-Data", "AVP 1400", "S6a", "HSS", "Nsmf_PDUSession", "nudm-sdm", "Nudm_SDM_Get", "GetNSSAI", "POST /sm-contexts", "nnrf-disc /nf-instances", "PFCP", "Create Session Request", "F-TEID", "gtpv2 32", "gtpv2 ie 87", "gtp-u ext 0x85", "Session Establishment Request", "Create PDR", "pfcp 50", "pfcp ie 56", "pfcp cause 64", "diam.avp/10415/1400", "gtp.msg/v2c/32", "pfcp.ie/1".',
    ),
  kind: kindSchema
    .optional()
    .describe(
      "Only this kind: cmd (Diameter command), avp, app (Diameter application), if (interface), nf (network function), svc (5GC SBI service), proto (protocol), gtpmsg (GTP message), gtpie (GTP information element), gtpcause (GTP cause value), gtpext (GTP-U or GTPv1-C extension header), pfcpmsg (PFCP message), pfcpie (PFCP information element), pfcpcause (PFCP cause value).",
    ),
  interface: z.string().max(40).optional().describe('Only entities on this interface, by name or id: "S6a", "if/Gx", "S11".'),
  protocol: z
    .string()
    .max(40)
    .optional()
    .describe('Only this protocol and its entries, by name, alias, or id: "GTPv2-C", "GTPv1-C", "GTP-U" (GTPv1-U), "PFCP", "proto/GTPv2-C".'),
  limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`Matches to return, ${DEFAULT_LIMIT} by default.`),
  detail: z
    .boolean()
    .optional()
    .describe(
      "For SBI services and operations: every HTTP operation with its operationId, request and response bodies, success codes, and callbacks, and each stage-2 operation with its stage-3 clause. Off by default, which prints a method, path, and summary table.",
    ),
});

export type LookupInput = z.output<typeof lookupParameters>;

/** "S6a" or "if/S6a" to the interface id, matching names case-insensitively. */
function interfaceId(dataset: Dataset, value: string | undefined): string | null {
  if (value === undefined) return null;
  if (entityKind(value) === "if" && dataset.byId.has(value)) return value;
  const wanted = value.toLowerCase();
  for (const entity of dataset.byId.values()) {
    if (entity.kind === "if" && (entity.name.toLowerCase() === wanted || entity.id.slice(3).toLowerCase() === wanted)) {
      return entity.id;
    }
  }
  throw new Error(`no interface named "${value}"`);
}

/** "GTPv2-C", "gtpv1-u", "v2c", or "proto/GTP-U" to the protocol id, matching names and aliases loosely. */
function protocolId(dataset: Dataset, value: string | undefined): string | null {
  if (value === undefined) return null;
  if (entityKind(value) === "proto" && dataset.byId.has(value)) return value;
  const wanted = normalize(value);
  for (const [slug, version] of Object.entries(GTP_VERSIONS)) {
    if (wanted === slug) return version.protocol;
  }
  for (const entity of dataset.byId.values()) {
    if (entity.kind === "proto" && [entity.name, ...entity.aliases].some((name) => normalize(name) === wanted)) return entity.id;
  }
  throw new Error(`no protocol named "${value}"`);
}

/** The one entry a filtered search finds by exact name or code, or null when it finds none or several. */
function resolveFiltered(dataset: Dataset, query: string, filters: SearchFilters): Entity | null {
  const [top, next] = search(dataset, query, filters, 2);
  if (!top || (top.match !== "exact" && top.match !== "code")) return null;
  if (next && next.score === top.score) return null;
  return top.entity;
}

/** One entry in full, with the diagrams that draw it and an interface's roaming roles. */
export function entityText(entity: Entity, dataset: Dataset, pluginId: string, detail = false): string {
  const refs = diagramRefsText(entity.id, dataset, pluginId);
  const text = formatEntity(entity, dataset, pluginId, { detail });
  return refs ? `${text}\n${refs}` : text;
}

/** Matching SBI operations as `search --json` prints them. */
function operationJson(match: OperationMatch, dataset: Dataset): object {
  if (match.kind === "schema") return match.keys.map((key) => ({ key, ...dataset.components.schemas[key] }));
  if (match.kind === "stage2") return { service: match.service.id, operation: match.operation };
  return match.rows.map((row) => ({ service: row.service.id, api: row.api.name ?? row.api.file, baseUri: row.api.baseUri, stage2: row.stage2, ...row.operation, responses: row.operation.responses.map((response) => resolveResponse(dataset.components, response)) }));
}

/** Whether a service passes a lookup's interface and protocol filters. */
function serviceFilter(filters: SearchFilters): (service: ServiceEntity) => boolean {
  return (service) =>
    (!filters.interface || service.interfaces.includes(filters.interface)) && (!filters.protocol || filters.protocol === "proto/SBI");
}

/** Whether a lookup has no kind, interface, or protocol filter, so a schema name may match. */
function unfiltered(filters: { kinds: readonly unknown[]; interface: unknown; protocol: unknown }): boolean {
  return filters.kinds.length === 0 && !filters.interface && !filters.protocol;
}

/** The SBI operations a query names, as markdown: a table, and each operation in full when there are few or `detail` is set. */
export function operationText(match: OperationMatch, detail: boolean, dataset: Dataset): string {
  if (match.kind === "stage2") {
    const { service, operation } = match;
    const lines = [`## SBI operation ${service.name}_${operation.name}`];
    const consumers = operation.consumers.map((id) => id.replace(/^nf\//, "")).join(", ");
    lines.push([operation.semantics, consumers ? `consumers: ${consumers}` : null].filter(Boolean).join(" · ") || "stage-2 operation");
    if (operation.via) lines.push(`Implemented by ${operation.via.replace(/^svc\//, "")} (see that service).`);
    const rows = service.apis.flatMap((api) => apiRows(service, api)).filter((row) => row.stage2.includes(operation.name));
    const callbacks = operation.http.filter((http) => http.callback);
    if (rows.length === 0 && callbacks.length === 0) {
      lines.push("Not mapped to HTTP: stage 3 gives no mapping this reference could confirm.");
    }
    if (rows.length > 0) lines.push("", ...apiTable(rows.slice(0, API_ROW_LIMIT), dataset.components, { detail }));
    if (rows.length > API_ROW_LIMIT) lines.push(`… ${rows.length - API_ROW_LIMIT} more.`);
    for (const callback of callbacks) lines.push(`Callback, producer to consumer: ${callback.method} ${callback.path}`);
    if (operation.missed > 0) lines.push("The stage-3 clause has request steps this mapping does not cover; it may be incomplete.");
    if (operation.stage3) lines.push(`Stage 3: ${specLabel(operation.stage3)}`);
    if (detail || rows.length <= DETAIL_MATCH_LIMIT) {
      for (const row of rows.slice(0, MAX_LIMIT)) lines.push("", ...operationDetail(row, dataset.components, detail));
    }
    lines.push(`Service: svc/${service.name}`);
    return lines.join("\n");
  }
  if (match.kind === "schema") {
    const lines = [`## Schema ${match.name} (${match.keys.length === 1 ? "1 definition" : `${match.keys.length} definitions`})`];
    for (const key of match.keys.slice(0, DETAIL_MATCH_LIMIT)) {
      lines.push("", ...schemaLines(dataset.components, key, detail ? SCHEMA_FULL : SCHEMA_BRIEF));
      const users = operationsUsing(dataset, key);
      if (users.length > 0) {
        const named = users.slice(0, 10).map((row) => `${row.operation.method} ${row.operation.path} (${row.api.name ?? row.api.file})`);
        lines.push(`Used by ${users.length} operation${users.length === 1 ? "" : "s"}: ${named.join("; ")}${users.length > 10 ? "; …" : ""}`);
      }
    }
    if (match.keys.length > DETAIL_MATCH_LIMIT) lines.push("", `… ${match.keys.length - DETAIL_MATCH_LIMIT} more definitions: ${match.keys.slice(DETAIL_MATCH_LIMIT).join(", ")}`);
    return lines.join("\n");
  }
  const lines = [`## SBI operations matching ${match.how} (${match.rows.length})`, ...apiTable(match.rows.slice(0, API_ROW_LIMIT), dataset.components, { service: true })];
  if (match.rows.length > API_ROW_LIMIT) lines.push(`… ${match.rows.length - API_ROW_LIMIT} more; narrow it with an API name or a longer path.`);
  if (detail || match.rows.length <= DETAIL_MATCH_LIMIT) {
    for (const row of match.rows.slice(0, MAX_LIMIT)) lines.push("", ...operationDetail(row, dataset.components, detail));
  }
  return lines.join("\n");
}

/** An entry as `show --json` prints it; an interface also lists the roaming roles the diagrams draw it with. */
function entityJson(entity: Entity, dataset: Dataset): object {
  return entity.kind === "if" ? { ...entity, roaming: roamingRoles(entity.id, dataset) } : entity;
}

/**
 * Markdown for a lookup: the full entry when the query names one entity
 * exactly (within the filters, when given), followed by the other top
 * matches with their descriptions and spec references.
 */
export function lookup(dataset: Dataset, input: LookupInput, pluginId: string): string {
  const limit = input.limit ?? DEFAULT_LIMIT;
  const filters = {
    kinds: input.kind ? [input.kind] : [],
    interface: interfaceId(dataset, input.interface),
    protocol: protocolId(dataset, input.protocol),
  };
  const filtered = filters.kinds.length > 0 || filters.interface !== null || filters.protocol !== null;
  const exact = filtered ? resolveFiltered(dataset, input.query, filters) : resolve(dataset, input.query);
  const operations =
    exact === null && (filters.kinds.length === 0 || filters.kinds.includes("svc")) ? matchOperations(dataset, input.query, serviceFilter(filters), unfiltered(filters)) : null;
  const hits = operations?.kind === "http" ? [] : search(dataset, input.query, filters, limit + 1).filter((hit) => hit.id !== exact?.id);
  const parts: string[] = [];
  if (operations) parts.push(operationText(operations, input.detail ?? false, dataset));
  if (exact) parts.push(entityText(exact, dataset, pluginId, input.detail ?? false));
  const others = hits.slice(0, exact ? limit - 1 : limit);
  if (others.length > 0) {
    if (exact || operations) parts.push("Other matches:");
    parts.push(...others.map((hit) => formatHit(hit, dataset)));
  }
  if (parts.length === 0) {
    return `No telecom-ref entry matches "${input.query}". Try an abbreviation (ULR), a name (Subscription-Data, Create Session Request, Create PDR, Nudm_SDM), a code (1400, "gtpv2 32", "pfcp 50"), or an SBI path or operationId ("POST /sm-contexts", "GetNSSAI").`;
  }
  parts.push(`Rel-${dataset.meta.release} data. ${dataset.meta.notice}`);
  return parts.join("\n\n");
}

export default function plugin(bb: BbPluginApi): void {
  const dataset = bundledDataset();
  const docs = docsStore();

  bb.rpc.register(rpcContract, {
    docsManifest: () => docs.manifest(),
    docsSpec: async ({ name }) => ({ doc: await docs.spec(name) }),
    docsShell: () => docs.shell(),
    docsScalar: async () => ({ source: await docs.scalar() }),
  });

  bb.agents.registerTool({
    name: TOOL_NAME,
    description:
      `Look up 3GPP Diameter applications, commands, and AVPs (codes, vendor, type, flag rules, ABNF), GTPv2-C, GTPv1-C, and GTPv1-U messages (type values, request/response pairing, interfaces, per-message IE tables with presence and instance), IEs, cause values, and extension headers, PFCP (TS 29.244) messages (type values, node or session related, request/response pairing, Sxa/Sxb/Sxc/N4/N4mb applicability, per-message IE tables with grouped IEs such as Create PDR, PDI, Create FAR, Create URR, Create QER, and Usage Report nested, with presence and applicability), IE types, and cause values, EPC, CUPS, IMS, and 5GC interfaces, network functions, 5GC SBI services as the REST APIs they are (producer, consumers, stage-2 operations, and each service's OpenAPI API: base URI {apiRoot}/<apiName>/<apiVersion>, every resource's HTTP method and path with its operationId, summary, success codes, query, header, and path parameters, the request body, every response status with its body and headers, schema contents (attributes, types, required, enums, limits) of those bodies, custom operations, and callbacks, and which method and path each stage-2 operation maps to), and protocols (SBI, PFCP, GTP headers, NGAP, NAS, ...). Finds SBI operations both ways: by service or API name (Nudm_SDM, nudm-sdm), stage-2 operation (Nudm_SDM_Get), operationId (GetNSSAI), path (POST /sm-contexts, nnrf-disc /nf-instances), or schema name (SmContextCreateData, Snssai). Returns the best matches with summaries, cross-links, and spec clause references; set detail for every HTTP operation's parameters, responses, and schemas expanded several levels. SBI APIs are 3GPP ${dataset.meta.sbi.release}, from the OpenAPI files of forge.3gpp.org 5G_APIs at commit ${dataset.meta.sbi.commit.slice(0, 12)}; the rest is Rel-18.`,
    instructions: `Use ${TOOL_NAME} for Diameter AVP and command codes, flag rules, message formats, GTP message, IE, cause, and extension header values and message IE tables, PFCP message, IE, and cause values, header layout, and message and grouped IE tables, reference points, SBI services and their operations, HTTP methods, paths, and operationIds, protocols, and which interface or network function uses them, instead of recalling them from memory. Cite the spec clause it returns.`,
    presentation: { label: { pending: "Looking up telecom reference", completed: "Looked up telecom reference" } },
    parameters: lookupParameters,
    execute(input) {
      try {
        return lookup(dataset, input, bb.pluginId);
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  });

  const jsonOption = { json: { type: "boolean", description: "Print the result as JSON" } } as const;

  bb.cli.register(
    defineCli({
      name: "telecom-ref",
      summary: "Search 3GPP Rel-18 Diameter commands, AVPs, and applications, GTP messages, IEs, causes, and extension headers, PFCP messages, IEs, and causes, interfaces, network functions, and protocols, and REL-19 SBI service APIs",
      commands: {
        search: cliCommand({
          summary: "List the best matches for an abbreviation, name, or code",
          positionals: [
            {
              name: "query",
              description: 'For example "ULR", "Subscription-Data", "1400", "S6a", "PFCP", "Nnrf_NFDiscovery", "Create Session Request", "F-TEID", "gtpv2 32", "Create PDR", "pfcp 50", "pfcp cause 64"',
              required: true,
              variadic: true,
            },
          ],
          options: {
            ...jsonOption,
            kind: {
              type: "enum",
              values: [...KINDS],
              description: "Only this kind: cmd, avp, app, if, nf, svc, proto, gtpmsg, gtpie, gtpcause, gtpext, pfcpmsg, pfcpie, pfcpcause",
            },
            interface: { type: "string", description: 'Only entities on this interface, for example "S6a"' },
            protocol: { type: "string", description: 'Only this protocol and its entries, for example "GTPv2-C", "GTPv1-C", "GTP-U", "PFCP"' },
            limit: { type: "integer", min: 1, max: MAX_LIMIT, description: `Matches to print, 1-${MAX_LIMIT} (default 10)` },
            detail: { type: "boolean", description: "Print matching SBI operations and schemas in full: parameters, every response, nested schema attributes, callbacks" },
          },
          async run(input) {
            const query = [input.positionals.query].flat().join(" ");
            const limit = input.options.limit ?? 10;
            let filterInterface: string | null;
            try {
              filterInterface = interfaceId(dataset, input.options.interface);
            } catch (error) {
              throw new PluginCliError(error instanceof Error ? error.message : String(error), {
                code: "unknown_interface",
                hint: "Run `bb telecom-ref search <name> --kind if` to find interface names.",
              });
            }
            let filterProtocol: string | null;
            try {
              filterProtocol = protocolId(dataset, input.options.protocol);
            } catch (error) {
              throw new PluginCliError(error instanceof Error ? error.message : String(error), {
                code: "unknown_protocol",
                hint: "Run `bb telecom-ref search <name> --kind proto` to find protocol names.",
              });
            }
            const filters = { kinds: input.options.kind ? [input.options.kind] : [], interface: filterInterface, protocol: filterProtocol };
            const operations = filters.kinds.length === 0 || filters.kinds.includes("svc") ? matchOperations(dataset, query, serviceFilter(filters), unfiltered(filters)) : null;
            const hits = operations?.kind === "http" ? [] : search(dataset, query, filters, limit);
            if (input.options.json) {
              const entities = hits.map(({ id, score, match, entity }) => ({ id, score, match, entity }));
              if (!operations) return { exitCode: 0, stdout: `${JSON.stringify(entities)}\n` };
              return { exitCode: 0, stdout: `${JSON.stringify({ operations: operationJson(operations, dataset), entities })}\n` };
            }
            if (hits.length === 0 && !operations) return { exitCode: 1, stderr: `no match for "${query}"\n` };
            const blocks = [...(operations ? [operationText(operations, input.options.detail ?? false, dataset)] : []), ...hits.map((hit) => formatHit(hit, dataset))];
            return { exitCode: 0, stdout: `${blocks.join("\n\n")}\n` };
          },
        }),
        "diagram list": cliCommand({
          summary: "List the architecture diagrams (EPC, 5GC, interworking, IMS, roaming) with their spec figures",
          options: jsonOption,
          async run(input) {
            if (input.options.json) {
              const rows = DIAGRAMS.map(({ id, title, variant, group, figures }) => ({ id, title, variant, group, figures: figures.map(({ doc, clause, figure, title: name }) => ({ doc, clause, figure, title: name })) }));
              return { exitCode: 0, stdout: `${JSON.stringify(rows)}\n` };
            }
            const lines = DIAGRAMS.map((diagram) => {
              const figures = diagram.figures.map((figure) => `${figure.doc} Fig ${figure.figure}`).join("; ");
              return `${diagram.id}\t${diagram.title} · ${diagram.variant}\t${figures}`;
            });
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "diagram show": cliCommand({
          summary: "Print one diagram as text: its spec figures, nodes, and each interface with its two ends",
          positionals: [{ name: "id", description: 'A diagram id from `diagram list`, for example "5gc-sba" or "interworking"', required: true }],
          options: jsonOption,
          async run(input) {
            const diagram = diagramById(input.positionals.id);
            if (!diagram) {
              throw new PluginCliError(`no diagram "${input.positionals.id}"`, {
                code: "not_found",
                hint: "Run `bb telecom-ref diagram list` for the diagram ids.",
              });
            }
            return { exitCode: 0, stdout: input.options.json ? `${JSON.stringify(diagram)}\n` : `${diagramText(diagram, dataset, bb.pluginId)}\n` };
          },
        }),
        show: cliCommand({
          summary: "Print one entry with its cross-links, by id or exact abbreviation",
          positionals: [{ name: "id", description: 'An id such as "diam.avp/10415/1400" or "pfcp.msg/50", or an exact key such as "ULR" or "Nudm_SDM"', required: true }],
          options: { ...jsonOption, detail: { type: "boolean", description: "For an SBI service, every HTTP operation with its operationId, parameters, bodies, and response statuses, and each stage-2 operation's mapping and stage-3 clause" } },
          async run(input) {
            const entity = resolve(dataset, input.positionals.id);
            if (!entity) {
              throw new PluginCliError(`no single entry for "${input.positionals.id}"`, {
                code: "not_found",
                hint: `Run \`bb telecom-ref search ${input.positionals.id}\` to list candidates and their ids.`,
              });
            }
            return {
              exitCode: 0,
              stdout: input.options.json
                ? `${JSON.stringify(entityJson(entity, dataset))}\n`
                : `${entityText(entity, dataset, bb.pluginId, input.options.detail ?? false)}\n`,
            };
          },
        }),
      },
    }),
  );
}

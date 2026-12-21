import { Fragment, useState } from "react";
import { API_DOCS_RELEASE, apiDocsSpecName } from "./api-docs";
import { hasApiDocsSpec, OpenApiDocsButton, useApiDocsManifest } from "./api-docs-page";
import { apiRows, callbackRows, pathShape, type ApiRow } from "./api";
import type { Dataset } from "./dataset";
import { bodyText, parameterLine, resolveResponse, SCHEMA_BRIEF, SCHEMA_FULL, schemaLines } from "./schema";
import type { ApiBody, ApiResponse, Components, ServiceApi, ServiceEntity } from "./types";
import { EntityLink, SECTION_HEADING, SpecPill } from "./ui";

const TH = "py-1.5 pr-4 text-left text-xs font-normal text-muted-foreground";
const TD = "py-1.5 pr-4 align-baseline";

/** APIs with more operations than this get a filter box. */
const FILTER_FROM = 24;

export function MethodBadge({ method }: { method: string }) {
  return (
    <span className="inline-flex h-[18px] min-w-[3.25rem] shrink-0 items-center justify-center rounded bg-foreground/[0.06] px-1.5 font-mono text-[11px] leading-none font-semibold text-foreground">
      {method}
    </span>
  );
}

function bodies(labels: readonly string[]): string {
  return labels.length > 0 ? labels.join(" | ") : "none";
}

/** A body's name and media type; its schema attributes open below it. */
function BodyView({ body, components }: { body: ApiBody; components: Components }) {
  const [full, setFull] = useState(false);
  const refs = body.refs ?? [];
  return (
    <div className="space-y-1">
      <div className="font-mono break-all text-foreground">{bodyText(body)}</div>
      {refs.map((ref) => (
        <details key={ref} className="rounded border border-border/60 px-2 py-1">
          <summary className="cursor-pointer text-muted-foreground">Schema contents</summary>
          <pre className="mt-1 overflow-x-auto font-mono text-[11px] leading-snug whitespace-pre text-foreground">
            {schemaLines(components, ref, full ? SCHEMA_FULL : SCHEMA_BRIEF).join("\n")}
          </pre>
          <button type="button" className="mt-1 text-[11px] text-muted-foreground underline" onClick={() => setFull(!full)}>
            {full ? "Fewer levels" : "Open nested schemas"}
          </button>
        </details>
      ))}
    </div>
  );
}

function ResponseView({ response, components }: { response: ApiResponse; components: Components }) {
  const resolved = resolveResponse(components, response);
  return (
    <li className="space-y-1">
      <div>
        <span className="font-mono font-semibold text-foreground">{resolved.status}</span>
        {resolved.description ? <span className="text-muted-foreground"> {resolved.description}</span> : null}
      </div>
      {resolved.bodies?.map((body) => <BodyView key={`${body.media}${body.label}`} body={body} components={components} />)}
      {resolved.headers?.map((header) => (
        <div key={header.name} className="font-mono text-muted-foreground">
          header {header.name}: {header.type}
          {header.required ? ", required" : ""}
        </div>
      ))}
    </li>
  );
}

function OperationDetail({ row, components }: { row: ApiRow; components: Components }) {
  const { operation } = row;
  const facts: Array<[string, string]> = [
    ["URI", `${row.api.baseUri}${operation.path}`],
    ["operationId", operation.operationId ?? "—"],
  ];
  if (operation.custom) facts.push(["Custom operation", `${operation.custom} (RPC-style ${operation.method}, TS 29.501 §4.6.1.2)`]);
  for (const callback of operation.callbacks) facts.push([`Callback ${callback.name}`, `${callback.method} ${callback.uri} · ${bodies(callback.request)}`]);
  return (
    <div className="space-y-3 py-2 text-xs">
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 font-mono break-all text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="space-y-1">
        <h4 className="text-muted-foreground">Parameters{operation.parameters.length === 0 ? ": none" : ""}</h4>
        <ul className="space-y-0.5 font-mono break-all text-foreground">
          {operation.parameters.map((parameter) => (
            <li key={`${parameter.in}/${parameter.name}`}>{parameterLine(components, parameter).slice(2)}</li>
          ))}
        </ul>
      </div>
      <div className="space-y-1">
        <h4 className="text-muted-foreground">Request body{operation.requestBodies.length === 0 ? ": none" : operation.requestRequired ? " (required)" : ""}</h4>
        {operation.requestBodies.map((body) => (
          <BodyView key={`${body.media}${body.label}`} body={body} components={components} />
        ))}
      </div>
      <div className="space-y-1">
        <h4 className="text-muted-foreground">Responses</h4>
        <ul className="space-y-2">
          {operation.responses.map((response) => (
            <ResponseView key={response.status} response={response} components={components} />
          ))}
        </ul>
      </div>
    </div>
  );
}

function matches(row: ApiRow, filter: string): boolean {
  const wanted = filter.trim().toLowerCase();
  if (!wanted) return true;
  return [row.operation.method, row.operation.path, row.operation.operationId ?? "", row.operation.summary ?? "", ...row.stage2]
    .join(" ")
    .toLowerCase()
    .includes(wanted) || pathShape(row.operation.path).includes(pathShape(wanted));
}

/**
 * One API: base URI and source, then every method and path with its stage-2
 * operation; a row opens its details. `docsSpec` names the API's spec in the
 * full API docs, when they have it.
 */
function ApiTable({ service, api, components, docsSpec }: { service: ServiceEntity; api: ServiceApi; components: Components; docsSpec: string | null }) {
  const [open, setOpen] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const rows = apiRows(service, api);
  const shown = rows.filter((row) => matches(row, filter));
  const callbacks = callbackRows(service, api);
  return (
    <section className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className={SECTION_HEADING}>
          HTTP API · {api.name ?? api.file}
          {api.version ? ` ${api.version}` : ""} · {rows.length}
        </h2>
        <span className="ml-auto flex items-center gap-2">
          {docsSpec ? <OpenApiDocsButton spec={docsSpec} release={API_DOCS_RELEASE} /> : null}
          <SpecPill spec={api.spec} />
        </span>
      </div>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5 text-sm">
        <dt className="text-muted-foreground">Base URI</dt>
        <dd className="min-w-0 font-mono text-[13px] break-all">{api.baseUri}</dd>
        <dt className="text-muted-foreground">OpenAPI</dt>
        <dd className="min-w-0 text-muted-foreground">
          <span className="font-mono text-[13px] text-foreground">{api.file}</span>
          {api.apiVersion ? ` · API version ${api.apiVersion}` : ""}
          {api.annex ? ` · annex ${api.annex}` : ""}
        </dd>
      </dl>
      {rows.length > FILTER_FROM ? (
        <input
          type="search"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="Filter by path, method, operationId, or operation"
          aria-label={`Filter ${api.name ?? api.file} operations`}
          className="h-8 w-full max-w-sm rounded-md border border-border bg-transparent px-2.5 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-foreground/40"
        />
      ) : null}
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border">
            <th className={`${TH} w-16`}>Method</th>
            <th className={TH}>Path</th>
            <th className={TH}>Operation</th>
            <th className={`${TH} pr-0`}>Summary</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((row) => {
            const key = `${row.operation.method} ${row.operation.path}`;
            const expanded = open === key;
            return (
              <Fragment key={key}>
                <tr
                  className="cursor-pointer border-b border-border/50 last:border-b-0 hover:bg-foreground/[0.03]"
                  onClick={() => setOpen(expanded ? null : key)}
                  aria-expanded={expanded}
                >
                  <td className={TD}>
                    <MethodBadge method={row.operation.method} />
                  </td>
                  <td className={`${TD} font-mono text-[13px] break-all`}>
                    {row.operation.path}
                    {row.operation.custom ? <span className="ml-1.5 font-sans text-xs text-muted-foreground">custom</span> : null}
                  </td>
                  <td className={`${TD} font-mono text-[13px]`}>{row.stage2.length > 0 ? row.stage2.join(", ") : <span className="text-muted-foreground">—</span>}</td>
                  <td className={`${TD} pr-0 text-muted-foreground`}>{row.operation.summary ?? row.operation.operationId}</td>
                </tr>
                {expanded ? (
                  <tr className="border-b border-border/50">
                    <td />
                    <td colSpan={3} className="pr-0">
                      <OperationDetail row={row} components={components} />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {shown.length === 0 ? <p className="text-sm text-muted-foreground">No operation matches “{filter}”.</p> : null}
      {callbacks.length > 0 ? (
        <div className="space-y-1.5 pt-2">
          <h3 className="text-xs text-muted-foreground">Callbacks · producer to consumer</h3>
          <ul className="space-y-1 text-sm">
            {callbacks.map((callback) => (
              <li key={`${callback.method} ${callback.uri}`} className="flex flex-wrap items-baseline gap-x-2">
                <MethodBadge method={callback.method} />
                <span className="font-mono text-[13px] break-all">{callback.uri}</span>
                {callback.stage2.length > 0 ? <span className="font-mono text-[13px]">{callback.stage2.join(", ")}</span> : null}
                {callback.from ? (
                  <span className="text-xs text-muted-foreground">
                    URI from {callback.from.method} {callback.from.path}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

/** The HTTP mapping of each stage-2 operation, for the operations table. */
export function OperationHttpCell({ operation }: { operation: ServiceEntity["operations"][number] }) {
  if (operation.http.length === 0) return <span className="text-muted-foreground">not mapped</span>;
  return (
    <ul className="space-y-0.5">
      {operation.http.map((http) => (
        <li key={`${http.method} ${http.path}`} className="flex items-baseline gap-1.5">
          <MethodBadge method={http.method} />
          <span className="font-mono text-[12px] break-all">{http.path}</span>
          {http.callback ? <span className="text-xs text-muted-foreground">callback</span> : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * Every API of a service, and the stage-2 operations no API maps, under a
 * header that opens the full API docs. The tables are the Rel-18 lookup data;
 * the full docs are a later release.
 */
export function ServiceApis({ entity, dataset }: { entity: ServiceEntity; dataset: Dataset }) {
  const manifest = useApiDocsManifest();
  if (entity.apis.length === 0) {
    return entity.apiNote ? (
      <section className="space-y-2.5">
        <h2 className={SECTION_HEADING}>HTTP API</h2>
        <p className="text-sm text-muted-foreground">None: {entity.apiNote}.</p>
      </section>
    ) : null;
  }
  const via = entity.operations.filter((operation) => operation.via);
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-foreground/[0.03] px-3 py-2">
        <p className="text-xs text-muted-foreground">
          The HTTP API tables below are the Rel-18 lookup data. The full 3GPP 5G API docs, every spec browsable with schemas and examples, are {API_DOCS_RELEASE}.
        </p>
        <span className="ml-auto">
          <OpenApiDocsButton release={API_DOCS_RELEASE} />
        </span>
      </div>
      {entity.apis.map((api) => (
        <ApiTable
          key={api.file}
          service={entity}
          api={api}
          components={dataset.components}
          docsSpec={hasApiDocsSpec(manifest, api.file) ? apiDocsSpecName(api.file) : null}
        />
      ))}
      {via.map((operation) => (
        <p key={operation.name} className="text-sm text-muted-foreground">
          {operation.name} is carried by <EntityLink id={operation.via ?? ""} dataset={dataset} />.
        </p>
      ))}
    </>
  );
}

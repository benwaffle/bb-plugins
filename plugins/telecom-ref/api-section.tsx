import { Fragment, useState } from "react";
import { apiRows, callbackRows, pathShape, type ApiRow } from "./api";
import type { Dataset } from "./dataset";
import type { ServiceApi, ServiceEntity } from "./types";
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

function OperationDetail({ row }: { row: ApiRow }) {
  const { operation } = row;
  const facts: Array<[string, string]> = [
    ["URI", `${row.api.baseUri}${operation.path}`],
    ["operationId", operation.operationId ?? "—"],
    ["Request body", bodies(operation.request)],
    ["Success", operation.success.join(", ") || "—"],
    ["Response body", bodies(operation.response)],
  ];
  if (operation.custom) facts.push(["Custom operation", `${operation.custom} (RPC-style ${operation.method}, TS 29.501 §4.6.1.2)`]);
  for (const callback of operation.callbacks) facts.push([`Callback ${callback.name}`, `${callback.method} ${callback.uri} · ${bodies(callback.request)}`]);
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 py-2 text-xs">
      {facts.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 font-mono break-all text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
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

/** One API: base URI and source, then every method and path with its stage-2 operation; a row opens its details. */
function ApiTable({ service, api }: { service: ServiceEntity; api: ServiceApi }) {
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
        <span className="ml-auto">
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
                      <OperationDetail row={row} />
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

/** Every API of a service, and the stage-2 operations no API maps. */
export function ServiceApis({ entity, dataset }: { entity: ServiceEntity; dataset: Dataset }) {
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
      {entity.apis.map((api) => (
        <ApiTable key={api.file} service={entity} api={api} />
      ))}
      {via.map((operation) => (
        <p key={operation.name} className="text-sm text-muted-foreground">
          {operation.name} is carried by <EntityLink id={operation.via ?? ""} dataset={dataset} />.
        </p>
      ))}
    </>
  );
}

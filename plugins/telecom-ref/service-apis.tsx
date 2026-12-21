import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { API_DOCS_RELEASE, apiDocsAnchor, apiDocsSpecName, apiDocsSubPath } from "./api-docs";
import type { Dataset } from "./dataset";
import { PANEL_PATH } from "./format";
import type { ServiceApi, ServiceEntity } from "./types";
import { EntityLink } from "./ui";

/**
 * What a service page says about its HTTP APIs. The APIs themselves, their
 * resources, parameters, responses, and schemas, are on the API docs page;
 * the service page links each API and each mapped stage-2 operation there.
 */

export function MethodBadge({ method }: { method: string }) {
  return (
    <span className="inline-flex h-[18px] min-w-[3.25rem] shrink-0 items-center justify-center rounded bg-foreground/[0.06] px-1.5 font-mono text-[11px] leading-none font-semibold text-foreground">
      {method}
    </span>
  );
}

function useOpenDocs() {
  const navigate = useBbNavigate();
  return (spec: string, anchor?: string | null) => navigate.toPluginPanel(PANEL_PATH, { subPath: apiDocsSubPath(spec, anchor) });
}

/** Each API of a service, as a link to its spec on the API docs page. */
export function ServiceApiLinks({ entity }: { entity: ServiceEntity }) {
  const open = useOpenDocs();
  return (
    <span className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
      {entity.apis.map((api) => (
        <button
          key={api.file}
          type="button"
          onClick={() => open(apiDocsSpecName(api.file))}
          title={`${api.file} in the ${API_DOCS_RELEASE} API docs`}
          className="font-mono text-[13px] text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground"
        >
          {api.name ?? api.file}
          {api.version ? ` ${api.version}` : ""}
        </button>
      ))}
      <span className="text-xs text-muted-foreground">API docs {API_DOCS_RELEASE}</span>
    </span>
  );
}

/** The API a mapping names, among the service's own or, for an operation another service carries, that service's. */
function mappedApi(entity: ServiceEntity, operation: ServiceEntity["operations"][number], dataset: Dataset, name: string): ServiceApi | null {
  const owner = operation.via ? dataset.byId.get(operation.via) : entity;
  if (!owner || owner.kind !== "svc") return null;
  return owner.apis.find((api) => (api.name ?? api.file) === name) ?? null;
}

/**
 * The HTTP mapping of a stage-2 operation, for the operations table. A
 * request opens its operation on the API docs page; a callback opens the API.
 */
export function OperationHttpCell({ entity, operation, dataset }: { entity: ServiceEntity; operation: ServiceEntity["operations"][number]; dataset: Dataset }) {
  const open = useOpenDocs();
  if (operation.http.length === 0) return <span className="text-muted-foreground">not mapped</span>;
  return (
    <ul className="space-y-0.5">
      {operation.http.map((http) => {
        const api = mappedApi(entity, operation, dataset, http.api);
        const tag = http.callback ? null : api?.operations.find((op) => op.method === http.method && op.path === http.path)?.tag;
        const anchor = tag ? apiDocsAnchor(tag, http.method, http.path) : null;
        return (
          <li key={`${http.method} ${http.path}`} className="flex items-baseline gap-1.5">
            <MethodBadge method={http.method} />
            {api ? (
              <button
                type="button"
                onClick={() => open(apiDocsSpecName(api.file), anchor)}
                className="text-left font-mono text-[12px] break-all underline decoration-border underline-offset-2 hover:decoration-foreground"
              >
                {http.path}
              </button>
            ) : (
              <span className="font-mono text-[12px] break-all">{http.path}</span>
            )}
            {http.callback ? <span className="text-xs text-muted-foreground">callback</span> : null}
          </li>
        );
      })}
    </ul>
  );
}

/** Why a service has no API, or which stage-2 operations another service's API carries. */
export function ServiceApiNotes({ entity, dataset }: { entity: ServiceEntity; dataset: Dataset }) {
  const via = entity.operations.filter((operation) => operation.via);
  if (entity.apis.length === 0 && !entity.apiNote && via.length === 0) return null;
  return (
    <div className="space-y-1 text-sm text-muted-foreground">
      {entity.apis.length === 0 && entity.apiNote ? <p>No HTTP API: {entity.apiNote}.</p> : null}
      {via.map((operation) => (
        <p key={operation.name}>
          {operation.name} is carried by <EntityLink id={operation.via ?? ""} dataset={dataset} />.
        </p>
      ))}
    </div>
  );
}

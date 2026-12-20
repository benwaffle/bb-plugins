// @vitest-environment jsdom
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginNavPanelRegistration } from "@get-bb/plugin-sdk/app";
import { fireEvent } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { matchOperations } from "./api";
import { bundledDataset } from "./dataset";
import { schemaLines, SCHEMA_FULL } from "./schema";
import plugin, { lookup, TOOL_NAME } from "./server";
import type { ProtocolEntity, ServiceEntity } from "./types";

const dataset = bundledDataset();

function service(name: string): ServiceEntity {
  const entity = dataset.byId.get(`svc/${name}`);
  if (entity?.kind !== "svc") throw new Error(`no service ${name}`);
  return entity;
}

function http(name: string, operation: string): string[] {
  const op = service(name).operations.find((candidate) => candidate.name === operation);
  if (!op) throw new Error(`no operation ${name}.${operation}`);
  return op.http.map((h) => `${h.method} ${h.path}${h.callback ? " (callback)" : ""}`);
}

describe("SBI service APIs", () => {
  it("gives each API its apiName, version, base URI, file, and stage-3 clause", () => {
    const [api] = service("Nudm_SubscriberDataManagement").apis;
    expect(api).toMatchObject({ name: "nudm-sdm", version: "v2", baseUri: "{apiRoot}/nudm-sdm/v2", file: "TS29503_Nudm_SDM.yaml" });
    expect(api?.spec).toMatchObject({ doc: "TS 29.503", clause: "6.1" });
    expect(api?.fileVersion).toMatch(/^18\.\d+\.\d+$/);
    const nssai = api?.operations.find((op) => op.path === "/{supi}/nssai" && op.method === "GET");
    expect(nssai).toMatchObject({ operationId: "GetNSSAI", success: ["200"], response: ["Nssai"], custom: null });
  });

  it("maps stage-2 operations to methods and paths, custom operations, and callbacks", () => {
    expect(http("Nsmf_PDUSession", "CreateSMContext")).toEqual(["POST /sm-contexts"]);
    expect(http("Nsmf_PDUSession", "UpdateSMContext")).toEqual(["POST /sm-contexts/{smContextRef}/modify"]);
    expect(http("Nsmf_PDUSession", "SMContextStatusNotify")).toEqual(["POST {$request.body#/smContextStatusUri} (callback)"]);
    expect(http("Nnrf_NFDiscovery", "Request")).toEqual(["GET /nf-instances"]);
    expect(http("Nnrf_NFManagement", "NFRegister")).toContain("PUT /nf-instances/{nfInstanceID}");
    expect(http("Npcf_SMPolicyControl", "Delete")).toEqual(["POST /sm-policies/{smPolicyId}/delete"]);
    const modify = service("Nsmf_PDUSession").apis[0]?.operations.find((op) => op.path === "/sm-contexts/{smContextRef}/modify");
    expect(modify?.custom).toBe("modify");
  });

  it("lists operations stage 3 gives no confirmed mapping for instead of guessing", () => {
    const pdu = service("Nsmf_PDUSession");
    expect(pdu.unmapped).toContain("ContextRequest");
    expect(pdu.operations.find((op) => op.name === "ContextRequest")?.http).toEqual([]);
    for (const entity of dataset.byId.values()) {
      if (entity.kind !== "svc") continue;
      expect(entity.unmapped).toEqual(entity.operations.filter((op) => op.http.length === 0 && op.via === null).map((op) => op.name));
    }
  });

  it("explains a service with no API", () => {
    const entity = service("Nnwdaf_MLModelInfo");
    expect(entity.apis).toEqual([]);
    expect(entity.apiNote).toBe("no stage-3 spec defines this service");
  });

  it("describes SBI with a clause for every note", () => {
    const sbi = dataset.byId.get("proto/SBI") as ProtocolEntity;
    const titles = sbi.notes.map((note) => note.title);
    expect(titles).toEqual(expect.arrayContaining(["URI structure", "Custom operations", "Subscribe/notify", "Roaming over N32"]));
    for (const note of sbi.notes) {
      expect(note.spec.length).toBeGreaterThan(0);
      for (const ref of note.spec) expect(ref.clause).toBeTruthy();
    }
    expect(sbi.notes.find((note) => note.title === "Authorization and TLS")?.spec.map((ref) => ref.doc)).toContain("TS 33.501");
  });
});

describe("SBI operation lookups", () => {
  it("finds an operation by operationId, path, method and path, API and path, and full URI", () => {
    const rows = (query: string) => {
      const match = matchOperations(dataset, query);
      return match?.kind === "http" ? match.rows.map((row) => `${row.service.name} ${row.operation.method} ${row.operation.path}`) : [];
    };
    expect(rows("GetNSSAI")).toEqual(["Nudm_SubscriberDataManagement GET /{supi}/nssai"]);
    expect(rows("POST /sm-contexts")).toEqual(expect.arrayContaining(["Nsmf_PDUSession POST /sm-contexts"]));
    expect(rows("nnrf-disc /nf-instances")).toEqual(["Nnrf_NFDiscovery GET /nf-instances"]);
    expect(rows("{apiRoot}/nudm-sdm/v2/{supi}/nssai")).toEqual(["Nudm_SubscriberDataManagement GET /{supi}/nssai"]);
    // Variables match whatever they are named.
    expect(rows("nudm-sdm /{ueId}/nssai")).toEqual(["Nudm_SubscriberDataManagement GET /{supi}/nssai"]);
    expect(rows("DELETE /nf-instances/{id}")).toEqual(["Nnrf_NFManagement DELETE /nf-instances/{nfInstanceID}"]);
  });

  it("finds a stage-2 operation by its full name or an alias", () => {
    const match = matchOperations(dataset, "Nudm_SDM_Get");
    expect(match?.kind).toBe("stage2");
    if (match?.kind === "stage2") expect(match.service.name).toBe("Nudm_SubscriberDataManagement");
  });

  it("matches nothing for an unknown path, a bare word, or an unknown API", () => {
    expect(matchOperations(dataset, "/no-such-resource")).toBeNull();
    expect(matchOperations(dataset, "Get")).toBeNull();
    expect(matchOperations(dataset, "nfoo-bar /nf-instances")).toBeNull();
  });

  it("prints a compact method and path table for a service and its full rows on request", () => {
    const compact = lookup(dataset, { query: "Nudm_SDM" }, "telecom-ref");
    expect(compact).toContain("API nudm-sdm v2: {apiRoot}/nudm-sdm/v2 (TS29503_Nudm_SDM.yaml");
    expect(compact).toContain("| GET | `/{supi}/nssai` | Get | retrieve a UE's subscribed NSSAI |");
    expect(compact).toContain("Callbacks, producer to consumer: POST {$request.body#/callbackReference}");
    expect(compact).not.toContain("operationId");
    const detail = lookup(dataset, { query: "Nudm_SDM", detail: true }, "telecom-ref");
    expect(detail).toContain("| Method | Path | Operation | operationId | Params | Request | Responses |");
    expect(detail).toContain("| GET | `/{supi}/nssai` | Get | GetNSSAI | supported-features, plmn-id, disaster-roaming-ind, If-None-Match, If-Modified-Since | none | 200: Nssai;");
    expect(detail).toMatch(/- Info: PUT \/\{supi\}\/am-data\/sor-ack.*\(TS 29\.503 §5\.2\.2\.6\)/);
  });

  it("caps a large API in compact output and points at narrower lookups", () => {
    const output = lookup(dataset, { query: "Nudr_DataManagement" }, "telecom-ref");
    expect(output).toMatch(/… \d+ more; look up a path \(`nudr-dr \/path`\)/);
  });

  it("prints an operation in full when the query names one", () => {
    const output = lookup(dataset, { query: "GetNSSAI" }, "telecom-ref");
    expect(output).toContain("### GET {apiRoot}/nudm-sdm/v2/{supi}/nssai");
    expect(output).toContain("Stage-2 operation: Nudm_SubscriberDataManagement_Get");
  });

  it("lists query and header parameters with type, required, enum, and description", () => {
    const output = lookup(dataset, { query: "GetNSSAI" }, "telecom-ref");
    expect(output).toContain("- supi (path, required): Supi");
    expect(output).toMatch(/- plmn-id \(query, optional\): PlmnIdNid as application\/json — serving PLMN ID or SNPN ID/);
    expect(output).toMatch(/- disaster-roaming-ind \(query, optional\): boolean \[default false\]/);
    expect(output).toContain("- If-None-Match (header, optional): string");
    const ops = matchOperations(dataset, "GetNSSAI");
    const row = ops?.kind === "http" ? ops.rows[0] : null;
    expect(row?.operation.parameters.map((parameter) => parameter.in)).toEqual(["path", "query", "query", "query", "header", "header"]);
  });

  it("prints every response status, with bodies and headers, resolving shared responses", () => {
    const output = lookup(dataset, { query: "GetNSSAI" }, "telecom-ref");
    expect(output).toMatch(/- 200 Expected response[^\n]*\n\s+body: Nssai \(application\/json\)/);
    expect(output).toContain("header ETag: string");
    expect(output).toMatch(/- 404[^\n]*\n\s+body: ProblemDetails \(application\/problem\+json\)/);
    const op = matchOperations(dataset, "GetNSSAI");
    const row = op?.kind === "http" ? op.rows[0] : null;
    expect(row?.operation.responses.find((response) => response.status === "404")?.ref).toBe("TS29571_CommonData.yaml#404");
    expect(dataset.components.responses["TS29571_CommonData.yaml#404"]?.bodies?.[0]?.label).toBe("ProblemDetails");
  });

  it("expands the request body schema: attributes, types, required, enums, limits", () => {
    const output = lookup(dataset, { query: "POST nsmf-pdusession /sm-contexts" }, "telecom-ref");
    expect(output).toContain("Request body (required):");
    expect(output).toContain("multipart/related");
    expect(output).toMatch(/SmContextCreateData \(TS 29\.502 V18[^)]*TS29502_Nsmf_PDUSession\.yaml\): object/);
    expect(output).toMatch(/- servingNfId: NfInstanceId[^\n]*, required/);
    expect(output).toMatch(/- unauthenticatedSupi: boolean \[default false\]/);
    expect(output).toMatch(/- sNssai: Snssai/);
    expect(output).toMatch(/- sst: integer \[minimum 0, maximum 255\], required/);
  });

  it("looks a schema up by name with its attributes and where it is used", () => {
    const output = lookup(dataset, { query: "AccessType" }, "telecom-ref");
    expect(output).toContain("## Schema AccessType");
    expect(output).toContain("values: 3GPP_ACCESS | NON_3GPP_ACCESS");
    expect(output).toMatch(/Used by \d+ operations?:/);
    const create = lookup(dataset, { query: "SmContextCreateData" }, "telecom-ref");
    expect(create).toMatch(/- sst: integer \[minimum 0, maximum 255\], required — Unsigned integer/);
    expect(create).toMatch(/- sd: string \[pattern /);
    expect(lookup(dataset, { query: "GetNSSAI" }, "telecom-ref")).not.toContain("## Schema");
  });

  it("opens nested schemas only to the depth asked and survives cyclic schemas", () => {
    const brief = lookup(dataset, { query: "SmContextCreateData" }, "telecom-ref");
    const full = lookup(dataset, { query: "SmContextCreateData", detail: true }, "telecom-ref");
    expect(full.split("\n").length).toBeGreaterThan(brief.split("\n").length);
    expect(brief.split("\n").length).toBeLessThan(120);
    for (const key of Object.keys(dataset.components.schemas).slice(0, 3000)) {
      expect(schemaLines(dataset.components, key, SCHEMA_FULL).length).toBeLessThanOrEqual(402);
    }
  });

  it("keeps every schema and shared response an operation names in components", () => {
    const { schemas, responses, files } = dataset.components;
    expect(Object.keys(schemas).length).toBeGreaterThan(3000);
    for (const key of Object.keys(schemas)) expect(files[key.slice(0, key.indexOf("#"))]).toBeDefined();
    for (const entity of dataset.byId.values()) {
      if (entity.kind !== "svc") continue;
      for (const api of entity.apis) {
        for (const op of api.operations) {
          for (const response of op.responses) if (response.ref) expect(responses[response.ref]).toBeDefined();
          for (const body of op.requestBodies) for (const ref of body.refs ?? []) expect(schemas[ref]).toBeDefined();
          expect(op.success.every((code) => op.responses.some((response) => response.status === code))).toBe(true);
        }
      }
    }
  });

  it("leaves operations out when the kind filter excludes services", () => {
    const output = lookup(dataset, { query: "GetNSSAI", kind: "avp" }, "telecom-ref");
    expect(output).not.toContain("SBI operations matching");
  });
});

describe("bb telecom-ref with SBI queries", () => {
  async function host() {
    const { bb, harness } = createFakePluginHost({ pluginId: "telecom-ref" });
    await plugin(bb);
    return harness;
  }

  it("search finds a path and show --detail prints every operation", async () => {
    const harness = await host();
    const search = await harness.behavior.runCli(["search", "POST", "/sm-contexts"]);
    expect(search.exitCode).toBe(0);
    expect(search.stdout).toContain("## SBI operations matching POST /sm-contexts");
    const show = await harness.behavior.runCli(["show", "Nnrf_NFDiscovery", "--detail"]);
    expect(show.stdout).toContain("| GET | `/nf-instances` | Request | SearchNFInstances |");
  });

  it("the tool takes detail", async () => {
    const harness = await host();
    const output = await harness.behavior.callAgentTool(TOOL_NAME, { query: "Nsmf_PDUSession", detail: true });
    expect(String(output)).toContain("PostSmContexts");
  });
});

describe("service page", () => {
  let panel: PluginNavPanelRegistration;
  beforeAll(async () => {
    Element.prototype.scrollIntoView = () => {};
    const captured = await loadPluginApp(() => import("./app"));
    panel = captured.navPanels[0]!;
  });

  it("shows each operation's HTTP mapping and opens an API row's details", () => {
    const view = renderSlot(panel, { subPath: "svc/Nnrf_NFDiscovery" });
    expect(view.getByText("HTTP API · nnrf-disc v1 · 6")).toBeTruthy();
    expect(view.getByText("{apiRoot}/nnrf-disc/v1")).toBeTruthy();
    const row = view.getByText("Search a collection of NF Instances").closest("tr");
    expect(row).toBeTruthy();
    fireEvent.click(row!);
    expect(view.getByText("SearchNFInstances")).toBeTruthy();
    expect(view.getByText("Responses")).toBeTruthy();
    expect(view.getAllByText(/target-nf-type \(query, required\)/).length).toBeGreaterThan(0);
    expect(view.getAllByText("Schema contents").length).toBeGreaterThan(0);
    view.unmount();
  });

  it("filters a large API", () => {
    const view = renderSlot(panel, { subPath: "svc/Nudm_SubscriberDataManagement" });
    fireEvent.change(view.getByRole("searchbox", { name: "Filter nudm-sdm operations" }), { target: { value: "sor-ack" } });
    expect(view.getAllByText("/{supi}/am-data/sor-ack").length).toBeGreaterThan(0);
    expect(view.queryByText("retrieve a UE's subscribed NSSAI")).toBeNull();
    view.unmount();
  });

  it("shows the SBI notes with their clauses", () => {
    const view = renderSlot(panel, { subPath: "proto/SBI" });
    expect(view.getByText("How it works")).toBeTruthy();
    expect(view.getByText("Roaming over N32")).toBeTruthy();
    view.unmount();
  });
});

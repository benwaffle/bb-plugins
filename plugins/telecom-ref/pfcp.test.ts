import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { bundledDataset, bundledRaw } from "./dataset";
import { resolve, search } from "./search";
import plugin, { TOOL_NAME } from "./server";
import type { Entity, PfcpIeEntity, PfcpIeRow, PfcpIeTable, PfcpMessageEntity } from "./types";

const raw = bundledRaw();
const dataset = bundledDataset();

function entity(id: string): Entity {
  const found = dataset.byId.get(id);
  if (!found) throw new Error(`no entity ${id}`);
  return found;
}

function message(id: string): PfcpMessageEntity {
  const found = entity(id);
  if (found.kind !== "pfcpmsg") throw new Error(`${id} is a ${found.kind}`);
  return found;
}

function ie(id: string): PfcpIeEntity {
  const found = entity(id);
  if (found.kind !== "pfcpie") throw new Error(`${id} is a ${found.kind}`);
  return found;
}

function row(table: PfcpIeTable | null | undefined, name: string): PfcpIeRow {
  const found = table?.rows.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no row ${name} in ${table?.title}`);
  return found;
}

function clauses(item: Entity): string[] {
  return item.spec.map((ref) => `${ref.doc} §${ref.clause ?? ""}`);
}

async function host() {
  const { bb, harness } = createFakePluginHost({ pluginId: "telecom-ref" });
  await plugin(bb);
  return harness;
}

function text(result: unknown): string {
  if (typeof result === "string") return result;
  const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
  return content.map((part) => part.text ?? "").join("\n");
}

describe("PFCP spec version", () => {
  it("records TS 29.244 V18.10.0, the newest Rel-18 version", () => {
    expect(raw.meta.specVersions["TS 29.244"]).toBe("18.10.0");
    expect(entity("pfcp.msg/50").spec[0]).toEqual({ doc: "TS 29.244", version: "18.10.0", clause: "7.5.2" });
  });

  it("counts every message type, IE type, and cause value", () => {
    expect(raw.pfcpMessages).toHaveLength(25);
    expect(raw.pfcpIes).toHaveLength(352);
    expect(raw.pfcpCauses).toHaveLength(29);
  });
});

describe("PFCP values checked against TS 29.244", () => {
  it.each([
    ["pfcp.msg/1", "PFCP Heartbeat Request", "node", "TS 29.244 §7.4.2.1"],
    ["pfcp.msg/5", "PFCP Association Setup Request", "node", "TS 29.244 §7.4.4.1"],
    ["pfcp.msg/12", "PFCP Node Report Request", "node", "TS 29.244 §7.4.5.1"],
    ["pfcp.msg/14", "PFCP Session Set Deletion Request", "node", "TS 29.244 §7.4.6.1"],
    ["pfcp.msg/50", "PFCP Session Establishment Request", "session", "TS 29.244 §7.5.2"],
    ["pfcp.msg/52", "PFCP Session Modification Request", "session", "TS 29.244 §7.5.4"],
    ["pfcp.msg/54", "PFCP Session Deletion Request", "session", "TS 29.244 §7.5.6"],
    ["pfcp.msg/56", "PFCP Session Report Request", "session", "TS 29.244 §7.5.8"],
    ["pfcp.msg/57", "PFCP Session Report Response", "session", "TS 29.244 §7.5.9"],
  ])("message %s is %s, %s related (%s)", (id, name, scope, clause) => {
    const item = message(id);
    expect([item.name, item.scope]).toEqual([name, scope]);
    expect(clauses(item)).toEqual([clause, "TS 29.244 §7.3"]);
  });

  it("spells message 17 as its clause heading does, not as Table 7.3-1 misspells it", () => {
    expect(message("pfcp.msg/17").name).toBe("PFCP Session Set Modification Response");
  });

  it("pairs requests with responses", () => {
    expect(message("pfcp.msg/50").reply).toBe("pfcp.msg/51");
    expect(message("pfcp.msg/51").replyTo).toEqual(["pfcp.msg/50"]);
    expect(message("pfcp.msg/14").reply).toBe("pfcp.msg/15");
    expect(message("pfcp.msg/11")).toMatchObject({ reply: null, ieTables: [] });
  });

  it("takes a message's reference points from the Applicability columns of Table 7.3-1", () => {
    expect(message("pfcp.msg/50").interfaces).toEqual(["if/N4", "if/N4mb", "if/Sxa", "if/Sxa-Sxb", "if/Sxb", "if/Sxc"]);
    expect(message("pfcp.msg/15").interfaces).toEqual(["if/N4", "if/Sxa", "if/Sxa-Sxb", "if/Sxb"]);
    expect(message("pfcp.msg/17").interfaces).toEqual(["if/N4", "if/Sxa-Sxb", "if/Sxb"]);
  });

  it.each([
    ["pfcp.ie/1", "Create PDR", true, null],
    ["pfcp.ie/2", "PDI", true, null],
    ["pfcp.ie/3", "Create FAR", true, null],
    ["pfcp.ie/19", "Cause", false, "1"],
    ["pfcp.ie/21", "F-TEID", false, "1"],
    ["pfcp.ie/56", "PDR ID", false, "2"],
    ["pfcp.ie/57", "F-SEID", false, "9"],
    ["pfcp.ie/60", "Node ID", false, "1"],
    ["pfcp.ie/96", "Recovery Time Stamp", false, "4"],
    ["pfcp.ie/108", "FAR ID", false, "4"],
    ["pfcp.ie/112", "Graceful Release Period", false, "1"],
    ["pfcp.ie/255", "Redundant Transmission Parameters", true, null],
  ])("IE %s is %s (grouped %s, fixed octets %s)", (id, name, grouped, fixedOctets) => {
    expect(ie(id)).toMatchObject({ name, grouped, fixedOctets });
  });

  it("reads Fixed, Variable, and Extendable from Table 8.1.2-1", () => {
    expect(ie("pfcp.ie/19").length).toBe("Fixed");
    expect(ie("pfcp.ie/57").length).toBe("Extendable");
    expect(ie("pfcp.ie/299").length).toBe("Variable");
  });

  it("cites the clause that defines each IE", () => {
    expect(clauses(ie("pfcp.ie/19"))).toEqual(["TS 29.244 §8.2.1"]);
    expect(clauses(ie("pfcp.ie/1"))).toEqual(["TS 29.244 §7.5.2.2"]);
  });

  it("gives each context-specific IE the table of the message it names", () => {
    expect([ie("pfcp.ie/78").table?.table, ie("pfcp.ie/78").carriedIn]).toEqual(["7.5.5.2-1", ["pfcp.msg/53"]]);
    expect([ie("pfcp.ie/79").table?.table, ie("pfcp.ie/79").carriedIn]).toEqual(["7.5.7.2-1", ["pfcp.msg/55"]]);
    expect([ie("pfcp.ie/80").table?.table, ie("pfcp.ie/80").carriedIn]).toEqual(["7.5.8.3-1", ["pfcp.msg/56"]]);
    expect(ie("pfcp.ie/12").carriedIn).toEqual(["pfcp.msg/57"]);
    expect(ie("pfcp.ie/86").carriedIn).toEqual(["pfcp.msg/52"]);
  });

  it.each([
    [1, "Request accepted (success)", "acceptance"],
    [2, "More Usage Report to send", "acceptance"],
    [3, "Request partially accepted", "acceptance"],
    [64, "Request rejected (reason not specified)", "rejection"],
    [65, "Session context not found", "rejection"],
    [66, "Mandatory IE missing", "rejection"],
    [72, "No established PFCP Association", "rejection"],
    [73, "Rule creation/modification Failure", "rejection"],
    [77, "System failure", "rejection"],
    [80, "Unknown Pre-defined Rule", "rejection"],
  ])("cause %s is %s, %s", (code, name, category) => {
    expect(entity(`pfcp.cause/${code}`)).toMatchObject({ name, category, spec: [{ doc: "TS 29.244", clause: "8.2.1" }] });
  });

  it("leaves out reserved and spare cause values", () => {
    for (const code of [0, 4, 63, 90, 255]) expect(dataset.byId.has(`pfcp.cause/${code}`)).toBe(false);
  });
});

describe("PFCP message IE tables", () => {
  it("lists Session Establishment Request IEs with presence and the reference points they apply on", () => {
    const [table] = message("pfcp.msg/50").ieTables;
    expect(table).toMatchObject({ title: "Information Elements in a PFCP Session Establishment Request", table: "7.5.2.1-1" });
    expect(row(table, "Node ID")).toMatchObject({ ie: "pfcp.ie/60", presence: "M", applicability: ["Sxa", "Sxb", "Sxc", "N4", "N4mb"] });
    expect(row(table, "CP F-SEID")).toMatchObject({ ie: "pfcp.ie/57", type: "F-SEID", presence: "M" });
  });

  it("nests Create PDR, PDI, and the tables inside PDI", () => {
    const [table] = message("pfcp.msg/50").ieTables;
    const createPdr = row(table, "Create PDR");
    expect(createPdr.group?.table).toBe("7.5.2.2-1");
    expect(row(createPdr.group, "Precedence")).toMatchObject({ ie: "pfcp.ie/29", presence: "M", applicability: ["Sxb", "Sxc", "N4", "N4mb"] });
    const pdi = row(createPdr.group, "PDI");
    expect(pdi.group?.table).toBe("7.5.2.2-2");
    expect(row(pdi.group, "Local F-TEID")).toMatchObject({ ie: "pfcp.ie/21", presence: "O", applicability: ["Sxa", "Sxb", "N4"] });
    const multicast = row(pdi.group, "IP Multicast Addressing Info");
    expect(multicast.group?.table).toBe("7.5.2.2-4");
    expect(row(multicast.group, "Source IP Address")).toMatchObject({ ie: "pfcp.ie/192", presence: "O", applicability: ["N4"] });
  });

  it("uses the Usage Report IE of the message that carries it", () => {
    expect(row(message("pfcp.msg/53").ieTables[0], "Usage Report")).toMatchObject({ ie: "pfcp.ie/78" });
    expect(row(message("pfcp.msg/56").ieTables[0], "Usage Report")).toMatchObject({ ie: "pfcp.ie/80" });
  });

  it("links an IE to its messages and the grouped IEs that contain it", () => {
    expect(ie("pfcp.ie/56").parents).toContain("pfcp.ie/1");
    expect(ie("pfcp.ie/2").parents).toEqual(["pfcp.ie/1", "pfcp.ie/9"]);
    expect(ie("pfcp.ie/1").carriedIn).toEqual(["pfcp.msg/50", "pfcp.msg/52"]);
  });
});

describe("PFCP on interfaces and the protocol", () => {
  it("adds N4mb between the MB-SMF and the MB-UPF", () => {
    const n4mb = entity("if/N4mb");
    expect(n4mb.kind === "if" && n4mb.endpoints).toEqual(["nf/MB-SMF", "nf/MB-UPF"]);
    expect(n4mb.kind === "if" && n4mb.pfcpMessages).toContain("pfcp.msg/50");
    expect(entity("nf/MB-UPF").kind).toBe("nf");
  });

  it("prints the PFCP header with the S, MP, SEID, sequence number, and message priority fields", () => {
    const proto = entity("proto/PFCP");
    if (proto.kind !== "proto") throw new Error("not a protocol");
    expect(proto.header?.spec.clause).toBe("7.2.2");
    const fields = proto.header?.fields.map((field) => [field.octets, field.bits, field.name.split(" ")[0]]);
    expect(fields).toEqual(
      expect.arrayContaining([
        ["1", "8-6", "Version"],
        ["1", "2", "MP"],
        ["1", "1", "S"],
        ["5-12 (when S = 1)", null, "Session"],
        ["13-15 (5-7 when S = 0)", null, "Sequence"],
        ["16 (when S = 1)", "8-5", "Message"],
      ]),
    );
    expect(proto.messages).toContain("pfcp.msg/50");
  });
});

describe("PFCP search", () => {
  it("finds messages, IEs, and causes by name and by number", () => {
    expect(resolve(dataset, "Session Establishment Request")?.id).toBe("pfcp.msg/50");
    expect(resolve(dataset, "PFCP Session Establishment Request")?.id).toBe("pfcp.msg/50");
    expect(resolve(dataset, "Create PDR")?.id).toBe("pfcp.ie/1");
    expect(resolve(dataset, "F-SEID")?.id).toBe("pfcp.ie/57");
    expect(resolve(dataset, "pfcp 50")?.id).toBe("pfcp.msg/50");
    expect(resolve(dataset, "pfcp ie 56")?.id).toBe("pfcp.ie/56");
    expect(resolve(dataset, "pfcp cause 64")?.id).toBe("pfcp.cause/64");
  });

  it("filters by kind and protocol", () => {
    expect(search(dataset, "50", { kinds: ["pfcpmsg"], protocol: "proto/PFCP" }, 1)[0]?.id).toBe("pfcp.msg/50");
    expect(search(dataset, "1", { kinds: ["pfcpie"] }, 1)[0]?.id).toBe("pfcp.ie/1");
  });
});

describe(`${TOOL_NAME} and bb telecom-ref on PFCP`, () => {
  it("prints a message's full IE table with nested grouped IEs", async () => {
    const harness = await host();
    const output = text(await harness.behavior.callAgentTool(TOOL_NAME, { query: "pfcp 50", limit: 1 }));
    expect(output).toContain("PFCP Session Establishment Request");
    expect(output).toContain("PFCP message type 50");
    expect(output).toContain("- Node ID: Node ID (60), M, on Sxa/Sxb/Sxc/N4/N4mb");
    expect(output).toContain("  - PDI: PDI (2), M, on Sxa/Sxb/Sxc/N4/N4mb");
  });

  it("shows an IE and a cause by id from the CLI", async () => {
    const harness = await host();
    const shown = await harness.behavior.runCli(["show", "pfcp.ie/56"]);
    expect(shown.exitCode ?? 0).toBe(0);
    expect(shown.stdout).toContain("PDR ID");
    const cause = await harness.behavior.runCli(["search", "pfcp cause 64", "--limit", "1"]);
    expect(cause.stdout).toContain("Request rejected (reason not specified)");
  });
});

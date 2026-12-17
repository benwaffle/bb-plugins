import { describe, expect, it } from "vitest";
import { bundledDataset } from "./dataset";
import { lintLayout } from "./diagram-layout";
import type { Diagram } from "./diagram-types";
import { axesOf, DIAGRAMS, diagramRefsText, diagramsShowing, diagramText, edgeLabel, nodeLabel, pickDiagram, roamingRoles, validateDiagrams } from "./diagrams";

const dataset = bundledDataset();

/** A small valid diagram the failure cases below each break in one way. */
function sample(): Diagram {
  return {
    id: "sample",
    title: "Sample",
    group: "sample",
    variant: "Test",
    axes: {},
    summary: "",
    figures: [{ doc: "TS 23.401", clause: "4.2.1", figure: "4.2.1-1", title: "", shows: ["if/S11"] }],
    width: 400,
    height: 200,
    nodes: [
      { id: "mme", nfs: ["nf/MME"], x: 80, y: 100 },
      { id: "sgw", nfs: ["nf/SGW"], x: 320, y: 100 },
    ],
    edges: [{ if: "if/S11", from: "mme", to: "sgw" }],
  };
}

function messages(diagram: Diagram): string[] {
  return validateDiagrams([diagram], dataset).map((issue) => issue.message);
}

describe("bundled diagrams", () => {
  it("match the dataset and draw every interface their figures show", () => {
    expect(validateDiagrams(DIAGRAMS, dataset)).toEqual([]);
  });

  it.each(DIAGRAMS.map((diagram) => [diagram.id, diagram] as const))("%s has a clean layout", (_, diagram) => {
    expect(lintLayout(diagram, (edge) => edgeLabel(edge, dataset), (node, row) => nodeLabel(node, row, dataset))).toEqual([]);
  });

  it("cover the architecture views the reference promises", () => {
    expect(DIAGRAMS.map((diagram) => diagram.id)).toEqual(
      expect.arrayContaining(["epc", "epc-cups", "5gc-sba", "5gc-rp", "interworking", "ims", "epc-roaming-hr", "epc-roaming-lbo", "5gc-roaming-hr", "5gc-roaming-lbo"]),
    );
  });

  it("finds the diagrams that draw an entity", () => {
    expect(diagramsShowing("if/N26").map((diagram) => diagram.id)).toEqual(["interworking", "interworking-roaming-hr", "interworking-roaming-lbo"]);
    expect(diagramsShowing("nf/PGW-C").map((diagram) => diagram.id)).toEqual(["epc-cups", "interworking", "interworking-roaming-hr", "interworking-roaming-lbo"]);
  });

  it("prints a diagram as an adjacency list", () => {
    const text = diagramText(DIAGRAMS.find((diagram) => diagram.id === "interworking")!, dataset, "telecom-ref");
    expect(text).toContain("Source: TS 23.501 §4.3.1, Figure 4.3.1-1");
    expect(text).toContain("- HSS + UDM (nf/HSS + nf/UDM)");
    expect(text).toContain("- N26 (if/N26, GTPv2-C, control plane): MME — AMF");
    expect(text).toContain("- S5-U (if/S5, GTPv2-C / GTP-U, user plane): SGW — UPF + PGW-U");
    expect(text).toContain("Page: /plugins/telecom-ref/ref/diagram/interworking");
  });
});

describe("option buttons", () => {
  it("offers one axis per choice that varies in a family", () => {
    expect(axesOf("5gc")).toEqual([
      { axis: "Roaming", values: ["Non-roaming", "Home routed", "Local breakout"] },
      { axis: "View", values: ["Service-based", "Reference points"] },
    ]);
    expect(axesOf("epc").map((axis) => axis.axis)).toEqual(["Roaming", "Access", "Gateways"]);
    expect(axesOf("ims")).toEqual([{ axis: "Roaming", values: ["Non-roaming", "P-CSCF in VPLMN", "P-CSCF in HPLMN"] }]);
  });

  it("gives every view of a family its own options", () => {
    const seen = new Set(DIAGRAMS.map((diagram) => `${diagram.group}/${JSON.stringify(Object.entries(diagram.axes).sort())}`));
    expect(seen.size).toBe(DIAGRAMS.length);
    expect(DIAGRAMS.find((diagram) => diagram.id === "5gc-roaming-hr-rp")?.variant).toBe("Home routed, Reference points");
  });

  it("keeps the other options when one changes", () => {
    const hrRp = DIAGRAMS.find((diagram) => diagram.id === "5gc-roaming-hr-rp")!;
    expect(pickDiagram("5gc", { ...hrRp.axes, Roaming: "Local breakout" }, "Roaming").id).toBe("5gc-roaming-lbo-rp");
    expect(pickDiagram("5gc", { ...hrRp.axes, View: "Service-based" }, "View").id).toBe("5gc-roaming-hr");
    expect(pickDiagram("5gc", hrRp.axes).id).toBe("5gc-roaming-hr-rp");
  });

  it("falls back to the nearest view when a combination has no diagram", () => {
    const epc = DIAGRAMS.find((diagram) => diagram.id === "epc")!;
    expect(pickDiagram("epc", { ...epc.axes, Gateways: "CUPS split" }, "Gateways").id).toBe("epc-cups");
    expect(pickDiagram("epc", { ...epc.axes, Access: "3GPP" }, "Access").axes.Access).toBe("3GPP");
    expect(pickDiagram("interworking", { Roaming: "Local breakout" }, "Roaming").id).toBe("interworking-roaming-lbo");
  });
});

describe("roaming roles", () => {
  /** An S6a line from a VPLMN MME to an HPLMN HSS, which each failure case below breaks in one way. */
  function roaming(): Diagram {
    return {
      id: "roam",
      title: "Roam",
      group: "roam",
      variant: "Test",
      axes: {},
      summary: "",
      figures: [{ doc: "TS 23.401", clause: "4.2.2", figure: "4.2.2-1", title: "", shows: ["if/S6a"] }],
      width: 400,
      height: 200,
      regions: [
        { label: "VPLMN", x: 0, y: 0, w: 190, h: 200 },
        { label: "HPLMN", x: 210, y: 0, w: 190, h: 200 },
      ],
      nodes: [
        { id: "mme", nfs: ["nf/MME"], x: 80, y: 100 },
        { id: "hss", nfs: ["nf/HSS"], x: 320, y: 100 },
      ],
      edges: [{ if: "if/S6a", from: "mme", to: "hss", roles: ["vMME", "hHSS"] }],
    };
  }

  it("labels a roaming line with its reference point and roles", () => {
    expect(messages(roaming())).toEqual([]);
    expect(edgeLabel(roaming().edges[0]!, dataset)).toBe("S6a - vMME_hHSS");
  });

  it("flags a line between the PLMNs without roles", () => {
    const diagram = roaming();
    delete diagram.edges[0]!.roles;
    expect(messages(diagram)).toContainEqual("edge if/S6a mme→hss crosses between the VPLMN and the HPLMN without roles");
  });

  it("flags a role in the wrong PLMN", () => {
    const diagram = roaming();
    diagram.edges[0]!.roles = ["hMME", "hHSS"];
    expect(messages(diagram)).toContainEqual("edge if/S6a mme→hss: role hMME, but node mme is not in the HPLMN region");
  });

  it("flags a role that names another network function", () => {
    const diagram = roaming();
    diagram.edges[0]!.roles = ["vSGSN", "hHSS"];
    expect(messages(diagram)).toContainEqual("edge if/S6a mme→hss: role vSGSN names none of nf/MME");
  });

  it("needs a source for a roaming line no cited figure shows", () => {
    const diagram = roaming();
    diagram.figures = [];
    expect(messages(diagram)).toContainEqual("edge if/S6a mme→hss: no cited figure shows if/S6a, so the edge needs a source");
    diagram.edges[0]!.source = "TS 23.401 §4.2.3";
    expect(messages(diagram)).toEqual([]);
  });

  it("covers the inter-PLMN reference points of TS 23.501 §4.2.4", () => {
    const labels = (id: string) => roamingRoles(id, dataset).map((role) => role.label);
    expect(labels("if/N27")).toEqual(["N27 - vNRF_hNRF"]);
    expect(labels("if/N16")).toEqual(["N16 - vSMF_hSMF"]);
    expect(labels("if/N12")).toEqual(["N12 - vAMF_hAUSF"]);
    expect(labels("if/N8")).toEqual(["N8 - vAMF_hUDM"]);
    expect(labels("if/N10")).toEqual(["N10 - vSMF_hUDM"]);
    expect(labels("if/N24")).toEqual(["N24 - vPCF_hPCF"]);
    expect(labels("if/N31")).toEqual(["N31 - vNSSF_hNSSF"]);
    expect(labels("if/N58")).toEqual(["N58 - vAMF_hNSSAAF"]);
    expect(labels("if/N9")).toEqual(["N9 - vUPF_hUPF"]);
    expect(labels("if/N32")).toEqual(["N32-c - vSEPP_hSEPP", "N32-f - vSEPP_hSEPP"]);
    expect(labels("if/S8")).toEqual(["S8-C - vSGW_hPGW-C", "S8-U - vSGW_hPGW-U", "S8 - vSGW_hPGW"]);
    expect(labels("if/SWd")).toEqual(["SWd - vAAA-Proxy_hAAA-Server"]);
    expect(roamingRoles("if/N38", dataset)).toMatchObject([{ label: "N38 - vSMF_vSMF", interPlmn: false }]);
  });

  it("cites the figure behind each roaming role", () => {
    const [n27] = roamingRoles("if/N27", dataset);
    expect(n27?.sources).toEqual(["TS 23.501 §4.2.4, Figure 4.2.4-7"]);
    expect(n27?.diagrams).toEqual(["5gc-roaming-hr-rp", "5gc-roaming-lbo-rp"]);
    expect(roamingRoles("if/N32", dataset)[0]?.sources).toEqual(["TS 23.501 §4.2.4, Figure 4.2.4-3", "TS 29.573 §4.2.1", "TS 23.501 §4.2.4, Figure 4.2.4-1"]);
  });

  it("prints roles in the diagram text and the entry's diagram references alike", () => {
    const text = diagramText(DIAGRAMS.find((diagram) => diagram.id === "5gc-roaming-hr-rp")!, dataset, "telecom-ref");
    expect(text).toContain("- N27 - vNRF_hNRF (if/N27, HTTP/2 (SBI), control plane): vNRF — hNRF");
    expect(text).toContain("Roaming roles (v: VPLMN, h: HPLMN):\n");
    expect(text).toContain("- N16 - vSMF_hSMF: TS 23.501 §4.2.4, Figure 4.2.4-6");
    expect(diagramRefsText("if/N27", dataset, "telecom-ref")).toContain(
      "- N27 - vNRF_hNRF, VPLMN to HPLMN (TS 23.501 §4.2.4, Figure 4.2.4-7): 5gc-roaming-hr-rp, 5gc-roaming-lbo-rp",
    );
    expect(diagramRefsText("if/N38", dataset, "telecom-ref")).toContain("- N38 - vSMF_vSMF, within the VPLMN");
    expect(diagramRefsText("if/NoSuch", dataset, "telecom-ref")).toBeNull();
  });
});

describe("validateDiagrams", () => {
  it("accepts the sample", () => {
    expect(messages(sample())).toEqual([]);
  });

  it("flags a network function the dataset lacks", () => {
    const diagram = sample();
    diagram.nodes[0]!.nfs = ["nf/NoSuchNF"];
    expect(messages(diagram)).toContainEqual("node mme: nf/NoSuchNF is not in the dataset");
  });

  it("flags an interface the dataset lacks", () => {
    const diagram = sample();
    diagram.edges.push({ if: "if/S99", from: "mme", to: "sgw" });
    expect(messages(diagram)).toContainEqual("edge if/S99 mme→sgw: if/S99 is not an interface in the dataset");
  });

  it("flags an edge whose ends are not the interface's endpoints", () => {
    const diagram = sample();
    diagram.edges[0] = { if: "if/S6a", from: "mme", to: "sgw" };
    diagram.figures = [];
    expect(messages(diagram)).toContainEqual(expect.stringMatching(/^edge if\/S6a mme→sgw: nf\/MME to nf\/SGW does not match the endpoints of S6a/));
  });

  it("flags a self-link the dataset does not record", () => {
    const diagram = sample();
    diagram.edges.push({ if: "if/S11", from: "mme", to: "mme", loop: "bottom" });
    expect(messages(diagram)).toContainEqual(expect.stringContaining("does not match the endpoints of S11"));
  });

  it("flags an interface the cited figure shows but the diagram neither draws nor explains", () => {
    const diagram = sample();
    diagram.figures[0]!.shows.push("if/S1-MME");
    expect(messages(diagram)).toContainEqual("Figure 4.2.1-1 shows if/S1-MME, which the diagram neither draws nor lists as omitted");
    diagram.omitted = { "if/S1-MME": "left out on purpose" };
    expect(messages(diagram)).toEqual([]);
  });

  it("flags a label that names another interface", () => {
    const diagram = sample();
    diagram.edges[0]!.label = "S5-C";
    expect(messages(diagram)).toContainEqual('edge if/S11 mme→sgw: label "S5-C" does not name S11');
  });

  it("only lets a service-based interface's own NF attach to a bus", () => {
    const diagram = sample();
    diagram.buses = [{ id: "sbi", x1: 0, x2: 400, y: 30 }];
    diagram.edges.push({ if: "if/Namf", from: "mme", to: "sbi" });
    expect(messages(diagram)).toContainEqual(expect.stringContaining("MME does not exhibit Namf"));
  });
});

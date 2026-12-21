// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { fireEvent } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import type { PluginNavPanelRegistration } from "@get-bb/plugin-sdk/app";
import type { PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { rpcContract } from "./contract";

let panel: PluginNavPanelRegistration;

beforeAll(async () => {
  // jsdom does not lay out, so it has no scrollIntoView for the selected row.
  Element.prototype.scrollIntoView = () => {};
  const captured = await loadPluginApp(() => import("./app"));
  panel = captured.navPanels[0]!;
});

function selectedOption(view: ReturnType<typeof renderSlot>): string | null {
  return view.getAllByRole("option").find((option) => option.getAttribute("aria-selected") === "true")?.textContent ?? null;
}

describe("search query lifetime", () => {
  it("starts an empty, focused search when the panel opens at its root", () => {
    const earlier = renderSlot(panel, { subPath: "q/ULR" });
    expect((earlier.getByRole("combobox") as HTMLInputElement).value).toBe("ULR");
    earlier.unmount();

    const view = renderSlot(panel, { subPath: "" });
    const input = view.getByRole("combobox") as HTMLInputElement;
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    view.unmount();
  });

  it("restores the query from the route, as back from a detail page does", () => {
    renderSlot(panel, { subPath: "diam.avp/10415/1405" }).unmount();
    const view = renderSlot(panel, { subPath: "q/ULR" });
    expect((view.getByRole("combobox") as HTMLInputElement).value).toBe("ULR");
    view.unmount();
  });
});

describe("search keyboard navigation", () => {
  it("moves the selection with the arrows and opens it with Enter", () => {
    const view = renderSlot(panel, { subPath: "q/ULR" });
    const input = view.getByRole("combobox");
    expect(selectedOption(view)).toContain("Update-Location");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(selectedOption(view)).toContain("ULR-Flags");
    expect(input.getAttribute("aria-activedescendant")).toBe("telecom-ref-option-2");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(view.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "ref", options: { subPath: "diam.avp/10415/1405" } });
    view.unmount();
  });

  it("stops at the last option", () => {
    const view = renderSlot(panel, { subPath: "q/ULR" });
    const input = view.getByRole("combobox");
    const options = view.getAllByRole("option");
    for (let press = 0; press <= options.length; press += 1) fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(`telecom-ref-option-${options.length - 1}`);
    view.unmount();
  });

  it("returns to the top with ArrowUp and stops there", () => {
    const view = renderSlot(panel, { subPath: "q/ULR" });
    const input = view.getByRole("combobox");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(selectedOption(view)).toContain("Update-Location");
    view.unmount();
  });
});

describe("architecture diagrams", () => {
  it("draws every box and interface as a focusable button", () => {
    const view = renderSlot(panel, { subPath: "diagram/interworking" });
    const n26 = view.getByRole("button", { name: "N26 interface, MME to AMF" });
    expect(n26.getAttribute("tabindex")).toBe("0");
    expect(view.getByRole("button", { name: "PGW-C, PDN Gateway Control plane function" })).toBeTruthy();
    view.unmount();
  });

  it("picks an interface by click or Enter and keeps the pick in the route", () => {
    const view = renderSlot(panel, { subPath: "diagram/interworking" });
    fireEvent.click(view.getByRole("button", { name: "N26 interface, MME to AMF" }));
    expect(view.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "ref", options: { subPath: "diagram/interworking/if/N26", replace: true } });
    fireEvent.keyDown(view.getByRole("button", { name: "N11 interface, SMF + PGW-C to AMF" }), { key: "Enter" });
    expect(view.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "diagram/interworking/if/N11" } });
    view.unmount();
  });

  it("shows the picked entry's detail beside the diagram and opens the full entry", () => {
    const view = renderSlot(panel, { subPath: "diagram/interworking/if/N26" });
    const inspector = view.getByRole("complementary", { name: "Selection" });
    expect(inspector.textContent).toContain("GTPv2-C");
    expect(inspector.textContent).toContain("MME — AMF");
    fireEvent.click(view.getByRole("button", { name: /Open full entry/ }));
    expect(view.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "ref", options: { subPath: "if/N26" } });
    view.unmount();
  });

  it("switches between the views of one architecture, keeping the pick when the other view draws it", () => {
    const view = renderSlot(panel, { subPath: "diagram/5gc-sba/nf/AMF" });
    fireEvent.click(view.getByRole("button", { name: "Reference points" }));
    expect(view.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "diagram/5gc-rp/nf/AMF" } });
    view.unmount();
  });

  it("links an entry's page to the diagrams that draw it", () => {
    const view = renderSlot(panel, { subPath: "nf/PGW-C" });
    fireEvent.click(view.getByRole("link", { name: /EPC and 5GC interworking\s*Non-roaming/ }));
    expect(view.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "ref", options: { subPath: "diagram/interworking/nf/PGW-C" } });
    view.unmount();
  });
});

describe("roaming roles", () => {
  it("lists an interface's roaming labels and opens the diagram that draws one", () => {
    const view = renderSlot(panel, { subPath: "if/N27" });
    expect(view.getByRole("heading", { name: /Roaming roles/ })).toBeTruthy();
    expect(view.getByText("N27 - vNRF_hNRF")).toBeTruthy();
    expect(view.getByText(/VPLMN to HPLMN · TS 23\.501 §4\.2\.4, Figure 4\.2\.4-7/)).toBeTruthy();
    fireEvent.click(view.getByRole("link", { name: "5GC · Home routed, Reference points" }));
    expect(view.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "ref", options: { subPath: "diagram/5gc-roaming-hr-rp/if/N27" } });
    view.unmount();
  });
});

describe("GTP entry pages", () => {
  it("shows a message's IE table with grouped IEs nested and links each IE type", () => {
    const view = renderSlot(panel, { subPath: "gtp.msg/v2c/32" });
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Create Session Request");
    expect(view.getByRole("heading", { name: "Information Elements in a Create Session Request" })).toBeTruthy();
    expect(view.getByText("Bearer Context to be created within Create Session Request · Table 7.2.1-2")).toBeTruthy();
    fireEvent.click(view.getAllByRole("link", { name: "F-TEID" })[0]!);
    expect(view.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "ref", options: { subPath: "gtp.ie/v2c/87" } });
    view.unmount();
  });

  it("shows a protocol's header layout", () => {
    const view = renderSlot(panel, { subPath: "proto/GTP-U" });
    expect(view.getByRole("heading", { name: "Header" })).toBeTruthy();
    expect(view.getByText("PN (N-PDU Number flag)")).toBeTruthy();
    view.unmount();
  });
});

describe("full API docs", () => {
  const manifest = {
    release: "REL-19",
    commit: "e4979d6e1d0d181b5a97cc4732855128a1772e64",
    source: "https://forge.3gpp.org/rep/all/5G_APIs",
    builtAt: "2026-12-21T00:00:00.000Z",
    viewer: { scalar: "1.89.0" },
    groups: [{ name: "SMF", nf: "SMF", order: 0, popularity: 1 }],
    specs: [
      { name: "TS29502_Nsmf_PDUSession", label: "PDU Session", title: "Nsmf_PDUSession", ts: "29.502", version: "1.4.0", group: "SMF", groupKey: 0, order: 0, popularity: 1, operations: 12, usedBy: 3, file: "TS29502_Nsmf_PDUSession.json" },
    ],
  };
  const rpc: PluginRpcTestHandlers<typeof rpcContract> = {
    docsManifest: () => manifest,
    docsSpec: ({ name }) => ({ doc: name === "TS29502_Nsmf_PDUSession" ? JSON.stringify({ openapi: "3.0.0", paths: {} }) : null }),
    docsShell: () => ({ template: '<meta http-equiv="Content-Security-Policy" content="<!--@csp-->"><style><!--@chrome.css--></style><script><!--@chrome.js--></script><script id="g5-data" type="application/json"><!--@data--></script><script id="g5-scalar" type="application/json"><!--@scalar--></script>', css: "", js: "" }),
    docsScalar: () => ({ source: "window.Scalar = {}" }),
  };

  it("links a service's API to its spec and a mapped stage-2 operation to its operation in the docs", () => {
    const view = renderSlot(panel, { subPath: "svc/Nsmf_PDUSession" }, { rpc, experimental_rpcContract: rpcContract });
    expect(view.queryByRole("heading", { name: /^HTTP API/ })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "nsmf-pdusession v1" }));
    expect(view.navigateCalls.at(-1)).toEqual({ method: "toPluginPanel", path: "ref", options: { subPath: "api-docs/TS29502_Nsmf_PDUSession" } });
    fireEvent.click(view.getAllByRole("button", { name: "/sm-contexts" })[0]!);
    expect(view.navigateCalls.at(-1)).toEqual({
      method: "toPluginPanel",
      path: "ref",
      options: { subPath: "api-docs/TS29502_Nsmf_PDUSession/tag/sm-contexts-collection/POST/sm-contexts" },
    });
    view.unmount();
  });

  it("shows a spec in an iframe sandboxed to scripts only, with the network-free policy", async () => {
    const view = renderSlot(panel, { subPath: "api-docs/TS29502_Nsmf_PDUSession/tag/a/POST/sm-contexts" }, { rpc, experimental_rpcContract: rpcContract });
    const frame = (await view.findByTitle("Nsmf_PDUSession API docs")) as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    const srcdoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("default-src 'none'");
    expect(srcdoc).toContain('"anchor":"tag/a/POST/sm-contexts"');
    expect(srcdoc).toContain(JSON.stringify("window.Scalar = {}"));
    expect(view.getByText(/Diameter, GTP, PFCP, and the architecture are Rel-18/)).toBeTruthy();
    view.unmount();
  });

  it("says so when the spec is not in the docs", async () => {
    const view = renderSlot(panel, { subPath: "api-docs/TS00000_Missing" }, { rpc, experimental_rpcContract: rpcContract });
    expect(await view.findByText(/No spec named “TS00000_Missing” in the REL-19 docs/)).toBeTruthy();
    view.unmount();
  });
});

import epc from "./diagrams/epc.json";
import epcCups from "./diagrams/epc-cups.json";
import epcRoamingHr from "./diagrams/epc-roaming-hr.json";
import epcRoamingLbo from "./diagrams/epc-roaming-lbo.json";
import fivegcRp from "./diagrams/5gc-rp.json";
import fivegcSba from "./diagrams/5gc-sba.json";
import fivegcRoamingHr from "./diagrams/5gc-roaming-hr.json";
import fivegcRoamingLbo from "./diagrams/5gc-roaming-lbo.json";
import fivegcRoamingHrRp from "./diagrams/5gc-roaming-hr-rp.json";
import fivegcRoamingLboRp from "./diagrams/5gc-roaming-lbo-rp.json";
import epcRoamingN3gppHr from "./diagrams/epc-roaming-n3gpp-hr.json";
import epcRoamingN3gppLbo from "./diagrams/epc-roaming-n3gpp-lbo.json";
import ims from "./diagrams/ims.json";
import imsRoamingHome from "./diagrams/ims-roaming-pcscf-home.json";
import imsRoamingVisited from "./diagrams/ims-roaming-pcscf-visited.json";
import interworking from "./diagrams/interworking.json";
import interworkingRoamingHr from "./diagrams/interworking-roaming-hr.json";
import interworkingRoamingLbo from "./diagrams/interworking-roaming-lbo.json";
import { entityShortName, type Dataset } from "./dataset";
import { PANEL_PATH } from "./format";
import type { Diagram, DiagramEdge, DiagramNode } from "./diagram-types";
import type { Entity, InterfaceEntity } from "./types";

/** The axes the option buttons offer, in the order they are shown, with each axis's values in order. */
const AXES: ReadonlyArray<readonly [axis: string, values: readonly string[]]> = [
  ["Roaming", ["Non-roaming", "Home routed", "Local breakout", "P-CSCF in VPLMN", "P-CSCF in HPLMN"]],
  ["Access", ["3GPP", "3GPP + non-3GPP"]],
  ["Gateways", ["Combined", "CUPS split"]],
  ["View", ["Service-based", "Reference points"]],
];

type DiagramFile = Omit<Diagram, "variant">;

/** Every diagram file, in the order the picker lists them; the first of a group is its default view. */
const FILES: readonly DiagramFile[] = [
  epcCups,
  epc,
  fivegcSba,
  fivegcRp,
  interworking,
  interworkingRoamingHr,
  interworkingRoamingLbo,
  ims,
  imsRoamingVisited,
  imsRoamingHome,
  epcRoamingHr,
  epcRoamingLbo,
  epcRoamingN3gppHr,
  epcRoamingN3gppLbo,
  fivegcRoamingHr,
  fivegcRoamingLbo,
  fivegcRoamingHrRp,
  fivegcRoamingLboRp,
] as DiagramFile[];

/** The axes that take more than one value among a family's diagrams, each with its values in display order. */
export function axesOf(group: string): Array<{ axis: string; values: string[] }> {
  const family = FILES.filter((file) => file.group === group);
  return AXES.flatMap(([axis, order]) => {
    const found = new Set(family.map((file) => file.axes[axis]).filter((value): value is string => value !== undefined));
    const values = [...found].sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return values.length > 1 ? [{ axis, values }] : [];
  });
}

function variantOf(file: DiagramFile): string {
  return axesOf(file.group).map(({ axis }) => file.axes[axis]).filter(Boolean).join(", ") || "Default";
}

/** Every diagram, in the order the picker lists them; the first of a group is its default view. */
export const DIAGRAMS: readonly Diagram[] = FILES.map((file) => ({ ...file, variant: variantOf(file) }));

/**
 * The diagram of a family that best fits the options asked for. A `changed` axis must match when any
 * diagram can; the rest match as many as they can, so picking an option the other choices do not
 * allow moves them to the nearest view that does.
 */
export function pickDiagram(group: string, want: Readonly<Record<string, string>>, changed?: string): Diagram {
  const family = DIAGRAMS.filter((diagram) => diagram.group === group);
  const pinned = changed ? family.filter((diagram) => diagram.axes[changed] === want[changed]) : [];
  const pool = pinned.length > 0 ? pinned : family;
  const score = (diagram: Diagram) => Object.entries(want).filter(([axis, value]) => diagram.axes[axis] === value).length;
  return pool.reduce((best, diagram) => (score(diagram) > score(best) ? diagram : best), pool[0]!);
}

export function diagramById(id: string): Diagram | undefined {
  return DIAGRAMS.find((diagram) => diagram.id === id);
}

/** The first diagram of each group, for the picker. */
export function groupLeaders(): Diagram[] {
  const seen = new Set<string>();
  return DIAGRAMS.filter((diagram) => !seen.has(diagram.group) && seen.add(diagram.group));
}

/** Whether a diagram draws the entity: a network function in a box or an interface on a line. */
export function diagramShows(diagram: Diagram, id: string): boolean {
  return diagram.nodes.some((node) => node.nfs.includes(id)) || diagram.edges.some((edge) => edge.if === id);
}

export function diagramsShowing(id: string): Diagram[] {
  return DIAGRAMS.filter((diagram) => diagramShows(diagram, id));
}

export function diagramSubPath(id: string, focus?: string | null): string {
  return focus ? `diagram/${id}/${focus}` : `diagram/${id}`;
}

export function diagramPath(pluginId: string, id: string, focus?: string | null): string {
  return `/plugins/${pluginId}/${PANEL_PATH}/${diagramSubPath(id, focus)}`;
}

/** The name a node row shows: the figure's label, else the network function's name. */
export function nodeLabel(node: DiagramNode, row: number, dataset: Dataset): string {
  const label = node.labels?.[row];
  if (label) return label;
  const id = node.nfs[row] ?? "";
  const entity = dataset.byId.get(id);
  return entity ? entityShortName(entity) : id;
}

export function nodeTitle(node: DiagramNode, dataset: Dataset): string {
  return node.nfs.map((_, row) => nodeLabel(node, row, dataset)).join(" + ");
}

/** The interface's name as the line prints it, before any roaming roles: "S5-C", "N27". */
function baseLabel(edge: DiagramEdge, dataset: Dataset): string {
  if (edge.label) return edge.label;
  const entity = dataset.byId.get(edge.if);
  return entity ? entity.name : edge.if;
}

/** The label a line prints: "S11", or with roaming roles "N27 - vNRF_hNRF". */
export function edgeLabel(edge: DiagramEdge, dataset: Dataset): string {
  const base = baseLabel(edge, dataset);
  return edge.roles ? `${base} - ${edge.roles.join("_")}` : base;
}

/** Where an edge ends: a node's title, or "SBI" for a bus. */
export function endTitle(diagram: Diagram, id: string, dataset: Dataset): string {
  const node = diagram.nodes.find((candidate) => candidate.id === id);
  return node ? nodeTitle(node, dataset) : "SBI";
}

export interface DiagramIssue {
  diagram: string;
  message: string;
}

function asInterface(entity: Entity | undefined): InterfaceEntity | null {
  return entity?.kind === "if" ? entity : null;
}

/** The PLMN a node's centre lies in, by the diagram's VPLMN and HPLMN regions: "v", "h", or null. */
function plmnOf(diagram: Diagram, node: DiagramNode): "v" | "h" | null {
  for (const region of diagram.regions ?? []) {
    const plmn = region.label === "VPLMN" ? "v" : region.label === "HPLMN" ? "h" : null;
    const inside = node.x >= region.x && node.x <= region.x + region.w && node.y >= region.y && node.y <= region.y + region.h;
    if (plmn && inside) return plmn;
  }
  return null;
}

const compact = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Whether a role's function ("SMF" of "vSMF") names one of the node's network functions, by id, name, alias, or box label. */
function roleNamesNode(node: DiagramNode, role: string, dataset: Dataset): boolean {
  const wanted = compact(role.slice(1));
  return node.nfs.some((nf, row) => {
    const entity = dataset.byId.get(nf);
    const names = [nf.slice(3), nodeLabel(node, row, dataset), ...(entity?.kind === "nf" ? [entity.name, ...entity.aliases] : [])];
    return names.some((name) => compact(name.replace(/^[VvHh]-/, "").replace(/^[vh](?=[A-Z])/, "")) === wanted);
  });
}

/** The figures and clauses an edge rests on: each cited figure that shows its interface, then its own source. */
function edgeSources(diagram: Diagram, edge: DiagramEdge): string[] {
  const figures = diagram.figures.filter((figure) => figure.shows.includes(edge.if)).map((figure) => `${figure.doc} §${figure.clause}, Figure ${figure.figure}`);
  return edge.source ? [...figures, edge.source] : figures;
}

/** Whether `a` and `b` can be the two ends of `item`: both are endpoints, and a self-link has the NF twice. */
function endsMatch(item: InterfaceEntity, a: string, b: string): boolean {
  if (!item.endpoints.includes(a) || !item.endpoints.includes(b)) return false;
  return a !== b || item.endpoints.filter((endpoint) => endpoint === a).length > 1;
}

/**
 * Every way a diagram can disagree with the dataset or the figures it cites:
 * an id the dataset lacks, an edge whose ends are not endpoints the dataset
 * records for its interface, a label that names another interface, and an
 * interface a cited figure shows that the diagram neither draws nor explains.
 */
export function validateDiagrams(diagrams: readonly Diagram[], dataset: Dataset): DiagramIssue[] {
  const issues: DiagramIssue[] = [];
  const ids = new Set<string>();
  const views = new Set<string>();
  for (const diagram of diagrams) {
    const issue = (message: string) => issues.push({ diagram: diagram.id, message });
    if (ids.has(diagram.id)) issue("duplicate diagram id");
    ids.add(diagram.id);
    if (!/^[a-z0-9-]+$/.test(diagram.id)) issue("diagram ids are lowercase letters, digits, and dashes");
    const view = `${diagram.group}/${JSON.stringify(Object.entries(diagram.axes ?? {}).sort())}`;
    if (views.has(view)) issue(`two diagrams of ${diagram.group} take the same options`);
    views.add(view);

    const nodes = new Map<string, DiagramNode>();
    for (const node of diagram.nodes) {
      if (nodes.has(node.id)) issue(`duplicate node id ${node.id}`);
      nodes.set(node.id, node);
      if (node.nfs.length === 0) issue(`node ${node.id} names no network function`);
      if (node.labels && node.labels.length > node.nfs.length) issue(`node ${node.id} has more labels than network functions`);
      for (const nf of node.nfs) {
        const entity = dataset.byId.get(nf);
        if (!entity) issue(`node ${node.id}: ${nf} is not in the dataset`);
        else if (entity.kind !== "nf") issue(`node ${node.id}: ${nf} is a ${entity.kind}, not a network function`);
      }
    }
    const buses = new Set((diagram.buses ?? []).map((bus) => bus.id));
    for (const bus of buses) if (nodes.has(bus)) issue(`bus ${bus} shares an id with a node`);
    for (const node of diagram.nodes) if (node.tap && !buses.has(node.tap)) issue(`node ${node.id} taps unknown bus ${node.tap}`);

    const drawn = new Set<string>();
    const seen = new Set<string>();
    for (const edge of diagram.edges) {
      const where = `edge ${edge.if} ${edge.from}→${edge.to}`;
      const item = asInterface(dataset.byId.get(edge.if));
      if (!item) {
        issue(`${where}: ${edge.if} is not an interface in the dataset`);
        continue;
      }
      drawn.add(edge.if);
      const key = `${edge.if}|${[edge.from, edge.to].sort().join("|")}|${edge.label ?? ""}`;
      if (seen.has(key)) issue(`${where} is drawn twice`);
      seen.add(key);
      const label = edgeLabel(edge, dataset);
      if (![item.name, ...item.aliases].some((name) => label.startsWith(name))) {
        issue(`${where}: label "${label}" does not name ${item.name}`);
      }
      const from = nodes.get(edge.from);
      if (!from) {
        issue(`${where}: no node ${edge.from}`);
        continue;
      }
      if (buses.has(edge.to)) {
        if (item.endpoints.length !== 1) issue(`${where}: only a service-based interface attaches to a bus`);
        if (!from.nfs.some((nf) => item.endpoints.includes(nf))) {
          issue(`${where}: ${from.nfs.join("+")} does not exhibit ${item.name} (exhibited by ${item.endpoints.join(", ")})`);
        }
        if (edge.roles) issue(`${where}: a bus attachment has no roaming roles`);
        continue;
      }
      const to = nodes.get(edge.to);
      if (!to) {
        issue(`${where}: no node or bus ${edge.to}`);
        continue;
      }
      if (edge.loop && edge.from !== edge.to) issue(`${where}: a loop starts and ends at the same node`);
      if (!edge.loop && edge.from === edge.to) issue(`${where}: an edge from a node to itself needs a loop side`);
      const match = from.nfs.some((a) => to.nfs.some((b) => endsMatch(item, a, b)));
      if (!match) {
        issue(`${where}: ${from.nfs.join("+")} to ${to.nfs.join("+")} does not match the endpoints of ${item.name} (${item.endpoints.join(", ")})`);
      }
      const plmns = [plmnOf(diagram, from), plmnOf(diagram, to)];
      if (edge.roles) {
        edge.roles.forEach((role, end) => {
          const node = end === 0 ? from : to;
          const plmn = role[0];
          if (plmn !== "v" && plmn !== "h") issue(`${where}: role ${role} starts with neither v nor h`);
          else if (plmns[end] !== plmn) issue(`${where}: role ${role}, but node ${node.id} is not in the ${plmn === "v" ? "VPLMN" : "HPLMN"} region`);
          if (!roleNamesNode(node, role, dataset)) issue(`${where}: role ${role} names none of ${node.nfs.join("+")}`);
        });
        if (edgeSources(diagram, edge).length === 0) issue(`${where}: no cited figure shows ${edge.if}, so the edge needs a source`);
      } else if (plmns[0] && plmns[1] && plmns[0] !== plmns[1]) {
        issue(`${where} crosses between the VPLMN and the HPLMN without roles`);
      }
    }

    const shown = new Set<string>();
    for (const figure of diagram.figures) {
      for (const id of figure.shows) {
        shown.add(id);
        if (!asInterface(dataset.byId.get(id))) issue(`Figure ${figure.figure} lists ${id}, which is not an interface in the dataset`);
        else if (!drawn.has(id) && !diagram.omitted?.[id]) issue(`Figure ${figure.figure} shows ${id}, which the diagram neither draws nor lists as omitted`);
      }
    }
    for (const id of Object.keys(diagram.omitted ?? {})) {
      if (!shown.has(id)) issue(`omitted ${id} is not shown by any cited figure`);
      if (drawn.has(id)) issue(`omitted ${id} is drawn after all`);
    }
  }
  return issues;
}

/** A diagram as text an agent can read: its sources, boxes, and each interface with its two ends. */
export function diagramText(diagram: Diagram, dataset: Dataset, pluginId: string): string {
  const lines = [`## ${diagram.title} · ${diagram.variant}`, diagram.summary, ""];
  for (const figure of diagram.figures) lines.push(`Source: ${figure.doc} §${figure.clause}, Figure ${figure.figure}: ${figure.title}`);
  lines.push("", "Nodes:");
  for (const node of diagram.nodes) lines.push(`- ${nodeTitle(node, dataset)} (${node.nfs.join(" + ")})`);
  lines.push("", "Interfaces:");
  for (const edge of diagram.edges) {
    const item = asInterface(dataset.byId.get(edge.if));
    const plane = edge.plane === "user" ? "user plane" : "control plane";
    const facts = [edge.if, item?.protocol, plane].filter(Boolean).join(", ");
    const to = edge.loop ? `${endTitle(diagram, edge.from, dataset)} (another instance)` : endTitle(diagram, edge.to, dataset);
    lines.push(`- ${edgeLabel(edge, dataset)} (${facts}): ${endTitle(diagram, edge.from, dataset)} — ${to}`);
  }
  const roaming = diagram.edges.filter((edge) => edge.roles);
  if (roaming.length > 0) {
    lines.push("", "Roaming roles (v: VPLMN, h: HPLMN):");
    for (const edge of roaming) lines.push(`- ${edgeLabel(edge, dataset)}: ${edgeSources(diagram, edge).join("; ")}`);
  }
  const omitted = Object.entries(diagram.omitted ?? {});
  if (omitted.length > 0) {
    lines.push("", "Shown in the cited figures but not drawn:");
    for (const [id, reason] of omitted) lines.push(`- ${id}: ${reason}`);
  }
  for (const note of diagram.notes ?? []) lines.push("", `Note: ${note}`);
  lines.push("", `Page: ${diagramPath(pluginId, diagram.id)}`);
  return lines.join("\n");
}

/** One roaming label an interface is drawn with, across every diagram that draws it so. */
export interface RoamingRole {
  /** The line's label: "N27 - vNRF_hNRF". */
  label: string;
  roles: [from: string, to: string];
  /** Whether the line runs between the VPLMN and the HPLMN, not within one PLMN as N38 between V-SMFs does. */
  interPlmn: boolean;
  /** The figures and clauses it rests on: "TS 23.501 §4.2.4, Figure 4.2.4-7". */
  sources: string[];
  /** The ids of the diagrams that draw it. */
  diagrams: string[];
}

/** The roaming roles an interface is drawn with, one entry per label, in diagram order. */
export function roamingRoles(id: string, dataset: Dataset): RoamingRole[] {
  const byLabel = new Map<string, RoamingRole>();
  for (const diagram of DIAGRAMS) {
    for (const edge of diagram.edges) {
      if (edge.if !== id || !edge.roles) continue;
      const label = edgeLabel(edge, dataset);
      const entry = byLabel.get(label) ?? { label, roles: edge.roles, interPlmn: edge.roles[0][0] !== edge.roles[1][0], sources: [], diagrams: [] };
      byLabel.set(label, entry);
      for (const source of edgeSources(diagram, edge)) if (!entry.sources.includes(source)) entry.sources.push(source);
      if (!entry.diagrams.includes(diagram.id)) entry.diagrams.push(diagram.id);
    }
  }
  return [...byLabel.values()];
}

/**
 * What the diagrams say about an entry, for the lookup tool and the CLI: the diagrams that draw it,
 * then, for an interface, each roaming label it is drawn with and the clauses behind it. Null when no
 * diagram draws it.
 */
export function diagramRefsText(id: string, dataset: Dataset, pluginId: string): string | null {
  const drawn = diagramsShowing(id);
  if (drawn.length === 0) return null;
  const lines = [`Diagrams: ${drawn.map((diagram) => `${diagram.id} (${diagramPath(pluginId, diagram.id, id)})`).join(", ")}`];
  const roles = roamingRoles(id, dataset);
  if (roles.length > 0) {
    lines.push("Roaming roles (v: VPLMN, h: HPLMN):");
    for (const role of roles) {
      const span = role.interPlmn ? "VPLMN to HPLMN" : `within the ${role.roles[0].startsWith("v") ? "VPLMN" : "HPLMN"}`;
      lines.push(`- ${role.label}, ${span} (${role.sources.join("; ")}): ${role.diagrams.join(", ")}`);
    }
  }
  return lines.join("\n");
}

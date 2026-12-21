import type { Activity } from "./contract.js";

/** Longest summary the server sends; the feed truncates further to one line. */
export const MAX_SUMMARY = 160;
/** Worker titles named in a summary; more than this shows only the count. */
export const MAX_NAMED_WORKERS = 3;
/** Newest events read per summary. */
export const EVENT_WINDOW = 100;

/**
 * The fields of a thread event item the summary reads. bb's items carry more,
 * and every field here is optional, so an item type this plugin does not know
 * still yields a generic label instead of failing.
 */
export interface ActivityItem {
  type: string;
  id: string;
  text?: string;
  command?: string;
  description?: string;
  tool?: string;
  path?: string;
  query?: string;
  queries?: readonly string[];
  url?: string;
  label?: string;
  changes?: readonly { path: string }[];
  presentation?: { label?: { pending?: string }; title?: string; detail?: string; suppress?: boolean };
}

export interface ActivityEvent {
  type: "item/started" | "item/completed";
  /** The turn the event belongs to, or null for a thread-scoped event. */
  turnId: string | null;
  item: ActivityItem;
}

export interface Worker {
  title: string | null;
}

/** Items that are the agent's own text or thinking, not work the user waits on. */
const NOT_WORK = new Set(["userMessage", "agentMessage", "reasoning", "plan", "contextCompaction"]);

function oneLine(text: string, max = MAX_SUMMARY): string {
  const line =
    text
      .split(/\r?\n/u)
      .map((part) => part.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+\.\s+)/u, "").replace(/[*`]+/gu, "").replace(/\s+/gu, " ").trim())
      .find((part) => part.length > 0) ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/u).filter((part) => part.length > 0);
  return parts.at(-1) ?? path;
}

/** What one in-flight item is doing, in the words bb's activity view uses where it has them. */
export function itemLabel(item: ActivityItem): string | null {
  const presentation = item.presentation;
  if (presentation?.suppress === true) return null;
  const pending = presentation?.label?.pending;
  const described = presentation?.title ?? (pending !== undefined && presentation?.detail ? `${pending}: ${presentation.detail}` : pending);
  switch (item.type) {
    case "commandExecution":
      return oneLine(item.description ?? presentation?.title ?? (item.command ? `Running ${item.command}` : "Running a command"));
    case "fileRead":
      return item.path ? `Reading ${baseName(item.path)}` : "Reading a file";
    case "imageView":
      return item.path ? `Viewing ${baseName(item.path)}` : "Viewing an image";
    case "search":
      return oneLine(item.query ? `Searching for ${item.query}` : "Searching");
    case "webSearch":
      return oneLine(item.queries?.[0] ? `Searching the web for ${item.queries[0]}` : "Searching the web");
    case "webFetch":
      return oneLine(item.url ? `Fetching ${item.url}` : "Fetching a page");
    case "fileChange": {
      const names = [...new Set((item.changes ?? []).map((change) => baseName(change.path)))];
      return names.length === 0 ? "Editing files" : oneLine(`Editing ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`);
    }
    case "delegation":
      return oneLine(item.label ? `Delegating: ${item.label}` : "Delegating to an agent");
    case "backgroundTask":
      return oneLine(item.description ?? "Running a background task");
    case "imageGeneration":
      return "Generating an image";
    case "planSteps":
      return "Updating the plan";
    case "toolCall":
      return oneLine(described ?? (item.tool ? `Using ${item.tool}` : "Using a tool"));
    default:
      return described === undefined ? null : oneLine(described);
  }
}

function workersSummary(workers: readonly Worker[]): Activity | null {
  if (workers.length === 0) return null;
  const noun = workers.length === 1 ? "worker" : "workers";
  const titles = workers.map((worker) => worker.title?.trim() ?? "").filter((title) => title.length > 0);
  const named = workers.length <= MAX_NAMED_WORKERS && titles.length === workers.length;
  return { kind: "workers", text: oneLine(named ? `Waiting on ${workers.length} ${noun}: ${titles.join(", ")}` : `Waiting on ${workers.length} ${noun}`) };
}

/**
 * One line on what the agent is doing, chosen from its newest events (newest
 * first) and its running workers. While a turn runs: the newest work item of
 * that turn still in flight, else the agent's latest reply line, else null
 * (the feed then says only that it is working). While idle: the running
 * workers, or null.
 */
export function summarizeActivity({ active, events, workers }: { active: boolean; events: readonly ActivityEvent[]; workers: readonly Worker[] }): Activity | null {
  if (!active) return workersSummary(workers);
  const turnId = events.find((event) => event.turnId !== null)?.turnId ?? null;
  const completed = new Set<string>();
  for (const event of events) {
    if (event.turnId !== turnId) continue;
    const { item } = event;
    if (event.type === "item/completed") {
      completed.add(item.id);
      // A reply newer than every unfinished item: the agent has moved on from
      // them (a background task, say), so its words say more.
      if (item.type === "agentMessage" && item.text !== undefined && oneLine(item.text).length > 0) return { kind: "reply", text: oneLine(item.text) };
      continue;
    }
    if (completed.has(item.id) || NOT_WORK.has(item.type)) continue;
    const label = itemLabel(item);
    if (label !== null && label.length > 0) return { kind: "tool", text: label };
  }
  return null;
}

export function sameActivity(a: Activity | null, b: Activity | null): boolean {
  return a === b || (a !== null && b !== null && a.kind === b.kind && a.text === b.text);
}

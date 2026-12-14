/**
 * Turns a thread's recorded events into a bounded plain-text transcript, and
 * measures the latest turn. Works for any provider: it reads only bb's
 * normalized event log (`client/turn/requested`, `item/completed`,
 * `turn/started`, `turn/completed`).
 */

export interface RecordedEvent {
  readonly seq: number;
  readonly type: string;
  readonly createdAt: number;
  readonly data: unknown;
}

export const TRANSCRIPT_EVENT_TYPES = [
  "client/turn/requested",
  "item/completed",
  "turn/started",
  "turn/completed",
] as const;

type Role = "USER" | "ASSISTANT" | "TOOL";

interface Entry {
  readonly role: Role;
  readonly text: string;
  readonly seq: number;
}

const USER_MESSAGE_CHARS = 8_000;
const ASSISTANT_MESSAGE_CHARS = 12_000;
const TOOL_CHARS = 3_000;
const DIFF_CHARS = 6_000;
const OMITTED = "[… omitted …]";

/** Item types that are not tool activity. */
const NON_TOOL_ITEMS = new Set(["reasoning", "userMessage", "agentMessage", "plan"]);

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Keeps the head and the tail, which is where errors and results usually are. */
export function bounded(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const marker = `\n${OMITTED}\n`;
  const room = Math.max(0, limit - marker.length);
  const head = Math.floor(room * 0.4);
  return value.slice(0, head) + marker + value.slice(value.length - (room - head));
}

function inputText(input: unknown): string {
  if (typeof input === "string") return input;
  if (!Array.isArray(input)) return "";
  return input
    .flatMap((part) => {
      const value = record(part);
      return typeof value.text === "string" ? [value.text] : [];
    })
    .join("\n");
}

/** One line per tool call: what ran and what came back, both bounded. */
export function describeTool(item: Record<string, unknown>): string {
  const type = text(item.type);
  const status = text(item.status);
  const suffix = status && status !== "completed" ? ` (${status})` : "";
  switch (type) {
    case "commandExecution": {
      const output = text(item.aggregatedOutput).trim();
      return [
        `ran \`${bounded(text(item.command), 600)}\`${suffix}`,
        output ? bounded(output, TOOL_CHARS) : "",
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? item.changes.map(record) : [];
      const lines = changes.map((change) => {
        const header = `${text(change.kind) || "update"} ${text(change.path)}`;
        const diff = text(change.diff).trim();
        return diff ? `${header}\n${bounded(diff, DIFF_CHARS)}` : header;
      });
      return [`edited files${suffix}`, ...lines].join("\n");
    }
    default: {
      const { id: _id, presentation: _presentation, type: _type, ...rest } = item;
      const json = JSON.stringify(rest, (key, value: unknown) => {
        if (/^(encryptedContent|encrypted_content|imageData|base64|audioData|bytes)$/iu.test(key)) {
          return "[binary omitted]";
        }
        if (typeof value === "string") {
          return value.startsWith("data:") ? "[media omitted]" : bounded(value, TOOL_CHARS);
        }
        return value;
      });
      return `${type || "tool"}${suffix} ${bounded(json, TOOL_CHARS)}`;
    }
  }
}

function toEntries(events: readonly RecordedEvent[]): Entry[] {
  const entries: Entry[] = [];
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    const data = record(event.data);
    if (event.type === "client/turn/requested") {
      const message = inputText(data.input).trim();
      if (message) {
        entries.push({ role: "USER", text: bounded(message, USER_MESSAGE_CHARS), seq: event.seq });
      }
    } else if (event.type === "item/completed") {
      const item = record(data.item);
      const type = text(item.type);
      if (type === "agentMessage") {
        const message = text(item.text).trim();
        if (message) {
          entries.push({ role: "ASSISTANT", text: bounded(message, ASSISTANT_MESSAGE_CHARS), seq: event.seq });
        }
      } else if (type && !NON_TOOL_ITEMS.has(type)) {
        entries.push({ role: "TOOL", text: describeTool(item), seq: event.seq });
      }
    }
  }
  return entries;
}

function format(entry: Entry): string {
  return `${entry.role}: ${entry.text}`;
}

/**
 * The conversation as `ROLE: text` blocks within `limit` characters. When it
 * does not fit, the first user message stays and the newest blocks fill the
 * rest, so the latest turn is always there in full. Empty when the
 * conversation has no assistant reply yet.
 */
export function buildTranscript(events: readonly RecordedEvent[], limit: number): string {
  const entries = toEntries(events);
  if (!entries.some((entry) => entry.role === "ASSISTANT")) return "";
  const blocks = entries.map(format);
  const total = blocks.reduce((sum, block) => sum + block.length + 2, 0);
  if (total <= limit) return blocks.join("\n\n");
  const firstUser = entries.findIndex((entry) => entry.role === "USER");
  const head = firstUser === -1 ? null : bounded(blocks[firstUser] ?? "", Math.floor(limit / 5));
  let used = (head?.length ?? 0) + OMITTED.length + 4;
  const tail: string[] = [];
  for (let index = blocks.length - 1; index > firstUser; index -= 1) {
    const block = blocks[index] ?? "";
    if (used + block.length + 2 > limit) {
      if (tail.length === 0) tail.unshift(bounded(block, limit - used));
      break;
    }
    used += block.length + 2;
    tail.unshift(block);
  }
  return [head, OMITTED, ...tail].filter((block): block is string => block !== null).join("\n\n");
}

export interface TurnStats {
  /** Tool calls finished in the latest turn. */
  readonly toolCalls: number;
  /** From `turn/started` to `turn/completed`, or to the last event. */
  readonly durationMs: number;
  /** Highest sequence seen; a check of this thread covers events up to here. */
  readonly latestSeq: number;
}

/** Measures the latest turn; null when the events hold no `turn/started`. */
export function latestTurnStats(events: readonly RecordedEvent[]): TurnStats | null {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const latestSeq = sorted.at(-1)?.seq ?? 0;
  let startIndex = -1;
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    if (sorted[index]?.type === "turn/started") {
      startIndex = index;
      break;
    }
  }
  const start = sorted[startIndex];
  if (start === undefined) return null;
  let toolCalls = 0;
  let end = start.createdAt;
  for (const event of sorted.slice(startIndex + 1)) {
    end = Math.max(end, event.createdAt);
    if (event.type !== "item/completed") continue;
    const type = text(record(record(event.data).item).type);
    if (type && !NON_TOOL_ITEMS.has(type)) toolCalls += 1;
  }
  return { toolCalls, durationMs: Math.max(0, end - start.createdAt), latestSeq };
}

export interface TurnGate {
  readonly minToolCalls: number;
  readonly minTurnSeconds: number;
}

/** A turn is long enough when it ran either many tools or for a long time. */
export function isLongTurn(stats: TurnStats, gate: TurnGate): boolean {
  return stats.toolCalls >= gate.minToolCalls || stats.durationMs >= gate.minTurnSeconds * 1_000;
}

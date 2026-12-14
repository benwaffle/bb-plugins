import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { QUOTE_INTRO, REALTIME_CHANNEL, TAG_LABELS, quoteNote } from "./channel.js";
import { createChecker, skipReason, type CheckResult, type CheckerConfig } from "./checker.js";
import {
  DEFAULT_CONTEXT_CHARACTERS,
  DEFAULT_MIN_TOOL_CALLS,
  DEFAULT_MIN_TURN_SECONDS,
  DEFAULT_MODEL,
  claudePathSchema,
  contextCharactersSchema,
  hostContract,
  minToolCallsSchema,
  minTurnSecondsSchema,
  modelSchema,
  rpcContract,
  type CompleteOutput,
  type Note,
  type Overrides,
} from "./contract.js";
import { createStore, effectiveEnabled, sumUsage, type CheckRecord } from "./store.js";

export const CLI_NAME = "you-should-know";
const HOST_CALL_GRACE_MS = 5_000;
const STATUS_TIMEOUT_MS = 10_000;

const USAGE = [
  `Usage: bb ${CLI_NAME} <command> [--json]`,
  "  status [--thread <id>]            settings, claude login, overrides, and check cost",
  "  list [--thread <id>] [--known | --checks]  recent notes, known topics, or the check log with costs",
  "  show <threadId>                   the note on screen in a thread",
  "  check <threadId>                  check a thread now, ignoring the turn-size gate",
  "  learn <noteId>                    fetch and print the explainer",
  "  known <noteId>                    Knew this already / Understood",
  "  dismiss <noteId>                  close a note without marking it known",
  "  quote <noteId>                    print the Chat in main session text and mark it discussed",
  "  forget <topic or noteId> | --all  let a topic be raised again",
  "  off|on [--thread <id> | --project <id>]  turn checks off or on; no flag is the global setting",
  "  reset --thread <id> | --project <id>     drop an override so the wider setting applies",
].join("\n");

interface ParsedArgv {
  readonly command: string | null;
  readonly positionals: string[];
  readonly json: boolean;
  readonly all: boolean;
  readonly known: boolean;
  readonly checks: boolean;
  readonly thread: string | null;
  readonly project: string | null;
}

export function parseArgv(argv: readonly string[]): ParsedArgv | { error: string } {
  const positionals: string[] = [];
  let json = false;
  let all = false;
  let known = false;
  let checks = false;
  let thread: string | null = null;
  let project: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--json") json = true;
    else if (arg === "--all") all = true;
    else if (arg === "--known") known = true;
    else if (arg === "--checks") checks = true;
    else if (arg === "--thread" || arg === "--project") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) return { error: `${arg} needs an id` };
      index += 1;
      if (arg === "--thread") thread = value;
      else project = value;
    } else if (arg.startsWith("--")) return { error: `Unknown flag ${arg}` };
    else positionals.push(arg);
  }
  const [command = null, ...rest] = positionals;
  return { command, positionals: rest, json, all, known, checks, thread, project };
}

function formatTokens(usage: NonNullable<CheckRecord["usage"]>): string {
  const input = usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens;
  return `${input} tokens in (${usage.cacheReadInputTokens} cache read, ${usage.cacheCreationInputTokens} cache write), ${usage.outputTokens} out, $${usage.costUsd.toFixed(4)} at list price`;
}

function formatNote(note: Note): string {
  return `${note.id}  [${TAG_LABELS[note.tag]}] ${note.text}\n    topic: ${note.topic} · ${note.status} · thread ${note.threadId} · ${new Date(note.createdAt).toISOString()}`;
}

function formatCheckRecord(entry: CheckRecord): string {
  const head = `${new Date(entry.at).toISOString()}  ${entry.kind} ${entry.outcome}  thread ${entry.threadId}  ${(entry.durationMs / 1000).toFixed(1)}s  ${entry.transcriptChars} chars  ${entry.model}`;
  const detail = entry.usage === null ? "" : `\n    ${formatTokens(entry.usage)}`;
  return `${head}${detail}${entry.error === null ? "" : `\n    ${entry.error}`}`;
}

function formatOverrides(overrides: Overrides): string[] {
  const lines: string[] = [];
  for (const [id, enabled] of Object.entries(overrides.projects)) lines.push(`project ${id}: ${enabled ? "on" : "off"}`);
  for (const [id, enabled] of Object.entries(overrides.threads)) lines.push(`thread ${id}: ${enabled ? "on" : "off"}`);
  return lines;
}

function formatCheckResult(result: CheckResult): string {
  if (!result.ran) return `No check: ${result.reason}`;
  const lines = [`Outcome: ${result.outcome}${result.error === null ? "" : ` (${result.error})`}`];
  if (result.note !== null) lines.push(formatNote(result.note));
  if (result.usage !== null) lines.push(`Cost: ${formatTokens(result.usage)}`);
  lines.push(`Took ${(result.durationMs / 1000).toFixed(1)}s, ${result.transcriptChars} transcript characters`);
  return lines.join("\n");
}

export default function plugin(bb: BbPluginApi): void {
  const settings = bb.settings.define({
    enabled: {
      type: "boolean",
      label: "Suggestions",
      description:
        "Check threads after long turns and show a note when there is something you would likely miss. Turn it off or on for one project or thread with bb you-should-know off --project <id> or --thread <id>, or from the card.",
      default: true,
    },
    model: {
      type: "string",
      label: "Claude model",
      description: "Model claude runs for checks and explainers: a full model name or an alias like sonnet.",
      experimental_schema: modelSchema,
      default: DEFAULT_MODEL,
    },
    minToolCalls: {
      type: "number",
      label: "Minimum tool calls",
      description: "A turn is checked when it ran at least this many tool calls, or ran for the minimum time below.",
      experimental_schema: minToolCallsSchema,
      default: DEFAULT_MIN_TOOL_CALLS,
    },
    minTurnSeconds: {
      type: "number",
      label: "Minimum turn length (seconds)",
      description: "A turn is checked when it ran at least this long, or ran the minimum number of tool calls above.",
      experimental_schema: minTurnSecondsSchema,
      default: DEFAULT_MIN_TURN_SECONDS,
    },
    contextCharacters: {
      type: "number",
      label: "Transcript budget (characters)",
      description:
        "Most conversation sent with each check. A longer conversation keeps its first message and as much of the latest work as fits.",
      experimental_schema: contextCharactersSchema,
      default: DEFAULT_CONTEXT_CHARACTERS,
    },
    otherProviders: {
      type: "boolean",
      label: "Check threads of other providers",
      description:
        "Also check Codex, Pi, and other non-Claude Code threads. Off by default: a check sends the thread's transcript to Anthropic through the primary machine's Claude Code login.",
      default: false,
    },
    claudePath: {
      type: "string",
      label: "claude path",
      description:
        "Absolute path to the claude binary on the primary machine. Leave empty to search PATH, ~/.local/bin, ~/.claude/local, and the Homebrew bin directories.",
      experimental_schema: claudePathSchema,
      default: "",
    },
  });

  const host = bb.hosts.experimental_client({ contract: hostContract });
  const store = createStore(bb.storage.kv);

  async function primaryHostId(): Promise<string> {
    const { primaryHostId } = await bb.sdk.system.config();
    if (primaryHostId === null) throw new Error("No primary machine is connected");
    return primaryHostId;
  }

  async function config(): Promise<CheckerConfig & { claudePath: string | null }> {
    const values = await settings.get();
    return {
      enabled: values.enabled,
      model: values.model,
      minToolCalls: values.minToolCalls,
      minTurnSeconds: values.minTurnSeconds,
      contextCharacters: values.contextCharacters,
      otherProviders: values.otherProviders,
      claudePath: values.claudePath === "" ? null : values.claudePath,
    };
  }

  async function complete(
    request: { system: string; prompt: string; timeoutMs: number },
    signal: AbortSignal,
  ): Promise<CompleteOutput> {
    const [hostId, values] = await Promise.all([primaryHostId(), config()]);
    return host.call(
      "complete",
      { ...request, model: values.model, claudePath: values.claudePath },
      { hostId, timeoutMs: request.timeoutMs + HOST_CALL_GRACE_MS, signal },
    );
  }

  const checker = createChecker({
    bb,
    store,
    config,
    complete,
    changed: (threadId) => bb.realtime.publish(REALTIME_CHANNEL, { threadId }),
    now: () => Date.now(),
    newId: () => `ysk_${randomUUID().replace(/-/gu, "").slice(0, 12)}`,
  });

  bb.events.on("thread.idle", (payload) => checker.onIdle(payload));
  bb.events.on("thread.active", ({ thread }) => checker.onActive(thread.id));
  bb.events.on("thread.archived", ({ thread }) => checker.onGone(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => checker.onGone(thread.id));
  bb.onDispose(() => checker.dispose());

  async function setOverride(scope: "thread" | "project", id: string, enabled: boolean | null) {
    const overrides = await store.setOverride(scope, id, enabled);
    if (scope === "thread") bb.realtime.publish(REALTIME_CHANNEL, { threadId: id });
    else bb.realtime.publish(REALTIME_CHANNEL, { projectId: id });
    return overrides;
  }

  bb.rpc.register(rpcContract, {
    get: ({ threadId }) => checker.state(threadId),
    learn: ({ noteId }) => checker.explain(noteId),
    act: ({ noteId, action }) => checker.act(noteId, action),
    setOverride: ({ scope, id, enabled }) => setOverride(scope, id, enabled),
    overrides: () => store.overrides(),
  });

  async function hostStatus(signal?: AbortSignal) {
    const [hostId, values] = await Promise.all([primaryHostId(), config()]);
    return host.call(
      "status",
      { claudePath: values.claudePath },
      { hostId, timeoutMs: STATUS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) },
    );
  }

  async function statusCommand(parsed: ParsedArgv, signal?: AbortSignal) {
    const [values, overrides, checks, claude] = await Promise.all([
      config(),
      store.overrides(),
      store.checks(),
      hostStatus(signal).catch((error: unknown) => ({
        claudePath: null,
        loggedIn: null,
        message: error instanceof Error ? error.message : String(error),
      })),
    ]);
    const threadView =
      parsed.thread === null
        ? null
        : await (async () => {
            const thread = await bb.sdk.threads.get({ threadId: parsed.thread ?? "" });
            const effective = effectiveEnabled(overrides, values.enabled, thread.id, thread.projectId);
            return {
              threadId: thread.id,
              projectId: thread.projectId,
              providerId: thread.providerId,
              skipped: skipReason(thread, values),
              enabled: effective.enabled,
              from: effective.source,
              checking: checker.isChecking(thread.id),
              note: await store.shownNote(thread.id),
            };
          })();
    const checkRuns = checks.filter((entry) => entry.kind === "check");
    const explainRuns = checks.filter((entry) => entry.kind === "explain");
    const outcomes: Record<string, number> = {};
    for (const entry of checkRuns) outcomes[entry.outcome] = (outcomes[entry.outcome] ?? 0) + 1;
    const checkUsage = sumUsage(checkRuns);
    const explainUsage = sumUsage(explainRuns);
    const view = {
      enabled: values.enabled,
      model: values.model,
      minToolCalls: values.minToolCalls,
      minTurnSeconds: values.minTurnSeconds,
      contextCharacters: values.contextCharacters,
      otherProviders: values.otherProviders,
      claude,
      overrides,
      checks: { count: checkRuns.length, outcomes, usage: checkUsage },
      explains: { count: explainRuns.length, usage: explainUsage },
      last: checks[0] ?? null,
      thread: threadView,
    };
    if (parsed.json) return JSON.stringify(view);
    const average = (total: typeof checkUsage) =>
      total.count === 0
        ? "none recorded"
        : formatTokens({
            inputTokens: Math.round(total.inputTokens / total.count),
            outputTokens: Math.round(total.outputTokens / total.count),
            cacheReadInputTokens: Math.round(total.cacheReadInputTokens / total.count),
            cacheCreationInputTokens: Math.round(total.cacheCreationInputTokens / total.count),
            costUsd: total.costUsd / total.count,
          });
    const lines = [
      `Suggestions: ${values.enabled ? "on" : "off"} globally`,
      `Model: ${values.model}`,
      `Checks after a turn with ${values.minToolCalls}+ tool calls or ${values.minTurnSeconds}s+`,
      `Transcript budget: ${values.contextCharacters} characters`,
      `Providers checked: ${values.otherProviders ? "all" : "Claude Code only"}`,
      `claude: ${claude.claudePath ?? "not found"}${claude.loggedIn === true ? " (logged in)" : ""}${claude.message === null ? "" : ` — ${claude.message}`}`,
      ...formatOverrides(overrides).map((line) => `Override: ${line}`),
      `Checks recorded: ${checkRuns.length}${checkRuns.length === 0 ? "" : ` (${Object.entries(outcomes).map(([name, n]) => `${n} ${name}`).join(", ")})`}`,
      `Average check: ${average(checkUsage)}`,
      `Average explainer: ${average(explainUsage)}`,
    ];
    if (threadView !== null) {
      lines.push(
        `Thread ${threadView.threadId}: ${threadView.enabled ? "on" : "off"} (from the ${threadView.from} setting)${threadView.checking ? ", checking now" : ""}`,
        threadView.skipped === null ? "Never skipped: checked after long turns" : `Skipped: ${threadView.skipped}`,
        threadView.note === null ? "No note on screen" : formatNote(threadView.note),
      );
    }
    return lines.join("\n");
  }

  async function overrideCommand(parsed: ParsedArgv, enabled: boolean | null): Promise<string> {
    if (parsed.thread !== null && parsed.project !== null) throw new Error("Give --thread or --project, not both");
    if (parsed.thread === null && parsed.project === null) {
      if (enabled === null) throw new Error("reset needs --thread <id> or --project <id>");
      await settings.experimental_set({ enabled });
      return parsed.json
        ? JSON.stringify({ scope: "global", enabled })
        : `Suggestions are ${enabled ? "on" : "off"} globally`;
    }
    const scope = parsed.thread !== null ? "thread" : "project";
    const id = parsed.thread ?? parsed.project ?? "";
    if (scope === "thread") await bb.sdk.threads.get({ threadId: id });
    else await bb.sdk.projects.get({ projectId: id });
    const overrides = await setOverride(scope, id, enabled);
    if (parsed.json) return JSON.stringify({ scope, id, enabled, overrides });
    return enabled === null
      ? `${scope} ${id} follows the wider setting again`
      : `Suggestions are ${enabled ? "on" : "off"} for ${scope} ${id}`;
  }

  async function requireNote(noteId: string | undefined): Promise<Note> {
    if (noteId === undefined) throw new Error("Give a note id; bb you-should-know list shows them");
    const note = await store.note(noteId);
    if (note === null) throw new Error(`No note ${noteId}`);
    return note;
  }

  bb.cli.register({
    name: CLI_NAME,
    summary: "Notes about things you would likely miss after long agent turns",
    commands: [
      { name: "status", summary: "Settings, claude login, overrides, and the measured cost of checks", usage: `bb ${CLI_NAME} status [--thread <id>] [--json]` },
      { name: "list", summary: "Recent notes; --known lists known topics, --checks the check log with tokens and cost", usage: `bb ${CLI_NAME} list [--thread <id>] [--known | --checks] [--json]` },
      { name: "show", summary: "The note on screen in a thread", usage: `bb ${CLI_NAME} show <threadId> [--json]` },
      { name: "check", summary: "Check a thread now, ignoring the turn-size gate", usage: `bb ${CLI_NAME} check <threadId> [--json]` },
      { name: "learn", summary: "Fetch and print a note's explainer (Learn more)", usage: `bb ${CLI_NAME} learn <noteId> [--json]` },
      { name: "known", summary: "Mark a note's topic known (Knew this already, Understood)", usage: `bb ${CLI_NAME} known <noteId> [--json]` },
      { name: "dismiss", summary: "Close a note without marking its topic known", usage: `bb ${CLI_NAME} dismiss <noteId> [--json]` },
      { name: "quote", summary: "Print the Chat in main session text and mark the note discussed", usage: `bb ${CLI_NAME} quote <noteId> [--json]` },
      { name: "forget", summary: "Let a known or recent topic be raised again", usage: `bb ${CLI_NAME} forget <topic|noteId> | --all [--json]` },
      { name: "off", summary: "Turn checks off globally, or for one thread or project", usage: `bb ${CLI_NAME} off [--thread <id> | --project <id>] [--json]` },
      { name: "on", summary: "Turn checks on globally, or for one thread or project", usage: `bb ${CLI_NAME} on [--thread <id> | --project <id>] [--json]` },
      { name: "reset", summary: "Drop a thread or project override", usage: `bb ${CLI_NAME} reset --thread <id> | --project <id> [--json]` },
    ],
    async run(argv, ctx) {
      const parsed = parseArgv(argv);
      if ("error" in parsed) return { exitCode: 1, stderr: `${parsed.error}\n${USAGE}` };
      const [first] = parsed.positionals;
      const out = (stdout: string) => ({ exitCode: 0, stdout });
      try {
        switch (parsed.command) {
          case "status":
            return out(await statusCommand(parsed, ctx.signal));
          case "list": {
            if (parsed.checks) {
              const records = (await store.checks()).filter(
                (entry) => parsed.thread === null || entry.threadId === parsed.thread,
              );
              return out(parsed.json ? JSON.stringify(records) : records.length === 0 ? "No checks recorded" : records.map(formatCheckRecord).join("\n"));
            }
            if (parsed.known) {
              const known = await store.known();
              return out(
                parsed.json
                  ? JSON.stringify(known)
                  : known.length === 0
                    ? "No topics marked known"
                    : known.map((entry) => `${entry.topic}\n    ${entry.text}`).join("\n"),
              );
            }
            const notes = (await store.notes()).filter(
              (note) => parsed.thread === null || note.threadId === parsed.thread,
            );
            return out(parsed.json ? JSON.stringify(notes) : notes.length === 0 ? "No notes" : notes.map(formatNote).join("\n"));
          }
          case "show": {
            if (first === undefined) break;
            const state = await checker.state(first);
            return out(parsed.json ? JSON.stringify(state) : state.note === null ? (state.checking ? "Checking now" : "No note on screen") : formatNote(state.note));
          }
          case "check": {
            if (first === undefined) break;
            const thread = await bb.sdk.threads.get({ threadId: first });
            const result = await checker.check(thread, { force: true });
            return out(parsed.json ? JSON.stringify(result) : formatCheckResult(result));
          }
          case "learn": {
            const note = await checker.explain((await requireNote(first)).id);
            return out(parsed.json ? JSON.stringify(note) : `[${TAG_LABELS[note.tag]}] ${note.text}\n\n${note.explanation ?? ""}`);
          }
          case "known":
          case "dismiss": {
            const note = await checker.act((await requireNote(first)).id, parsed.command === "known" ? "known" : "dismiss");
            return out(parsed.json ? JSON.stringify(note) : `${note.id} is ${note.status}`);
          }
          case "quote": {
            const note = await checker.act((await requireNote(first)).id, "discussed");
            const text = quoteNote(note.text);
            return out(parsed.json ? JSON.stringify({ note, text, intro: QUOTE_INTRO }) : text.trimEnd());
          }
          case "forget": {
            if (!parsed.all && parsed.positionals.length === 0) break;
            const removed = parsed.all ? await store.forgetAll() : await store.forget(parsed.positionals.join(" "));
            return out(parsed.json ? JSON.stringify({ removed }) : `Forgot ${removed} ${removed === 1 ? "entry" : "entries"}`);
          }
          case "off":
          case "on":
            return out(await overrideCommand(parsed, parsed.command === "on"));
          case "reset":
            return out(await overrideCommand(parsed, null));
        }
        return { exitCode: 1, stderr: USAGE };
      } catch (error) {
        return { exitCode: 1, stderr: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}

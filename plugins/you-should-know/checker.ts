import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import type { CompleteOutput, Note, NoteAction, ThreadState, Usage } from "./contract.js";
import {
  CHECK_SYSTEM,
  EXPLAIN_SYSTEM,
  checkPrompt,
  cleanExplanation,
  explainPrompt,
  parseCheckReply,
} from "./prompt.js";
import { effectiveEnabled, type CheckRecord, type Store } from "./store.js";
import {
  TRANSCRIPT_EVENT_TYPES,
  bounded,
  buildTranscript,
  isLongTurn,
  latestTurnStats,
  type RecordedEvent,
  type TurnStats,
} from "./transcript.js";

type Thread = PluginThreadEventPayloads["thread.idle"]["thread"];

/** Checks running at once across all threads. */
export const MAX_CONCURRENT_CHECKS = 2;
export const CHECK_TIMEOUT_MS = 120_000;
export const EXPLAIN_TIMEOUT_MS = 90_000;
const EVENT_PAGE_SIZE = 100;
const MAX_EVENT_PAGES = 8;

export interface CheckerConfig {
  readonly enabled: boolean;
  readonly model: string;
  readonly minToolCalls: number;
  readonly minTurnSeconds: number;
  readonly contextCharacters: number;
  /** Also check threads whose provider is not Claude Code. */
  readonly otherProviders: boolean;
}

export interface CheckerDeps {
  readonly bb: BbPluginApi;
  readonly store: Store;
  config(): Promise<CheckerConfig>;
  complete(
    request: { system: string; prompt: string; timeoutMs: number },
    signal: AbortSignal,
  ): Promise<CompleteOutput>;
  /** Tells open apps that a thread's note or check state changed. */
  changed(threadId: string): void;
  now(): number;
  newId(): string;
}

/** Why a check did or did not run, for logs, the CLI, and tests. */
export type CheckResult =
  | { readonly ran: false; readonly reason: string; readonly stats?: TurnStats }
  | {
      readonly ran: true;
      readonly outcome: CheckRecord["outcome"];
      readonly note: Note | null;
      readonly usage: Usage | null;
      readonly durationMs: number;
      readonly transcriptChars: number;
      readonly stats: TurnStats | null;
      readonly error: string | null;
    };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const CLAUDE_CODE_PROVIDER_ID = "claude-code";
/**
 * Plugins whose threads are user work rather than helpers: an automation run
 * is a task the user scheduled, so its thread is checked like any other.
 */
export const USER_WORK_PLUGIN_IDS: ReadonlySet<string> = new Set(["automations"]);

/**
 * Why a thread is never checked, or null when it may be:
 * - deleted, archived, or hidden threads;
 * - threads created by a plugin (`originPluginId`), such as this plugin's own
 *   or Composer Predictions' helpers, except automation runs;
 * - unless `otherProviders` is on, threads whose provider is not Claude Code,
 *   because the check sends the transcript to Anthropic through the primary
 *   machine's Claude Code login.
 */
export function skipReason(thread: Thread, options: { otherProviders: boolean }): string | null {
  if (thread.deletedAt !== null) return "the thread is deleted";
  if (thread.archivedAt !== null) return "the thread is archived";
  if (thread.visibility === "hidden") return "the thread is hidden";
  if (thread.originPluginId !== null && !USER_WORK_PLUGIN_IDS.has(thread.originPluginId)) {
    return `the thread belongs to the ${thread.originPluginId} plugin`;
  }
  if (!options.otherProviders && thread.providerId !== CLAUDE_CODE_PROVIDER_ID) {
    return `the thread runs on ${thread.providerId}, not Claude Code; turn on "Check threads of other providers" to send its transcript to Claude`;
  }
  return null;
}

class Semaphore {
  private running = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(private readonly size: number) {}

  async run<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> {
    while (this.running >= this.size) {
      signal.throwIfAborted();
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal.removeEventListener("abort", wake);
          resolve();
        };
        this.waiters.push(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
    signal.throwIfAborted();
    this.running += 1;
    try {
      return await task();
    } finally {
      this.running -= 1;
      this.waiters.shift()?.();
    }
  }
}

export function createChecker(deps: CheckerDeps) {
  const { bb, store } = deps;
  /** One check per thread at a time; its controller cancels it. */
  const checking = new Map<string, AbortController>();
  const explaining = new Map<string, Promise<Note>>();
  const slots = new Semaphore(MAX_CONCURRENT_CHECKS);

  async function readEvents(threadId: string, signal: AbortSignal): Promise<RecordedEvent[]> {
    const events: RecordedEvent[] = [];
    let beforeSeq: string | undefined;
    for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        order: "desc",
        limit: String(EVENT_PAGE_SIZE),
        types: [...TRANSCRIPT_EVENT_TYPES],
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        signal,
      });
      events.push(
        ...rows.map((row) => ({ seq: row.seq, type: row.type, createdAt: row.createdAt, data: row.data as unknown })),
      );
      if (rows.length < EVENT_PAGE_SIZE) break;
      beforeSeq = String(rows[rows.length - 1]?.seq ?? 0);
    }
    return events;
  }

  async function isEnabled(thread: Pick<Thread, "id" | "projectId">): Promise<boolean> {
    const [config, overrides] = await Promise.all([deps.config(), store.overrides()]);
    return effectiveEnabled(overrides, config.enabled, thread.id, thread.projectId).enabled;
  }

  async function runCheck(
    thread: Thread,
    options: { force: boolean },
    controller: AbortController,
  ): Promise<CheckResult> {
    const { signal } = controller;
    const config = await deps.config();
    if (!options.force && (await store.shownNote(thread.id)) !== null) {
      return { ran: false, reason: "a note is already on screen" };
    }
    const events = await readEvents(thread.id, signal);
    const stats = latestTurnStats(events);
    if (!options.force) {
      if (stats === null) return { ran: false, reason: "no finished turn" };
      if (!isLongTurn(stats, config)) return { ran: false, reason: "short turn", stats };
      if (stats.latestSeq <= (await store.lastCheckedSeq(thread.id))) {
        return { ran: false, reason: "this turn was already checked", stats };
      }
    }
    const transcript = buildTranscript(events, config.contextCharacters);
    if (transcript.length === 0) return { ran: false, reason: "no assistant reply yet" };
    // Recorded before the request, so a failing check does not run again on
    // every idle of the same turn.
    if (stats !== null) await store.setLastCheckedSeq(thread.id, stats.latestSeq);
    deps.changed(thread.id);
    const memory = await store.promptMemory();
    const startedAt = deps.now();
    const reply = await slots.run(
      () =>
        deps.complete(
          { system: CHECK_SYSTEM, prompt: checkPrompt({ transcript, ...memory }), timeoutMs: CHECK_TIMEOUT_MS },
          signal,
        ),
      signal,
    );
    const base = {
      threadId: thread.id,
      at: startedAt,
      kind: "check" as const,
      model: config.model,
      durationMs: deps.now() - startedAt,
      transcriptChars: transcript.length,
    };
    if (signal.aborted) {
      const usage = reply.ok ? reply.usage : null;
      await store.recordCheck({ ...base, outcome: "stale", usage, error: null });
      return { ran: true, outcome: "stale", note: null, usage, durationMs: base.durationMs, transcriptChars: transcript.length, stats, error: null };
    }
    if (!reply.ok) {
      await store.recordCheck({ ...base, outcome: "error", usage: null, error: reply.message });
      return { ran: true, outcome: "error", note: null, usage: null, durationMs: base.durationMs, transcriptChars: transcript.length, stats, error: reply.message };
    }
    const finish = async (outcome: CheckRecord["outcome"], note: Note | null, error: string | null): Promise<CheckResult> => {
      await store.recordCheck({ ...base, outcome, usage: reply.usage, error });
      return { ran: true, outcome, note, usage: reply.usage, durationMs: base.durationMs, transcriptChars: transcript.length, stats, error };
    };
    let parsed;
    try {
      parsed = parseCheckReply(reply.text);
    } catch (error) {
      return finish("error", null, `Unusable reply: ${errorMessage(error)}: ${bounded(reply.text.trim(), 300)}`);
    }
    if (parsed === null) return finish("none", null, null);
    if (await store.isRepeat(parsed.topic)) return finish("duplicate", null, null);
    const note = await store.addNote({
      id: deps.newId(),
      threadId: thread.id,
      projectId: thread.projectId,
      tag: parsed.tag,
      text: parsed.text,
      topic: parsed.topic,
      status: "shown",
      createdAt: deps.now(),
      explanation: null,
    });
    return finish("note", note, null);
  }

  async function check(thread: Thread, options: { force: boolean }): Promise<CheckResult> {
    const skip = skipReason(thread, await deps.config());
    if (skip !== null) return { ran: false, reason: skip };
    if (checking.has(thread.id)) return { ran: false, reason: "a check is already running for this thread" };
    if (!options.force && !(await isEnabled(thread))) return { ran: false, reason: "off for this thread" };
    const controller = new AbortController();
    checking.set(thread.id, controller);
    try {
      return await runCheck(thread, options, controller);
    } catch (error) {
      if (controller.signal.aborted) return { ran: false, reason: "cancelled: the thread moved on" };
      throw error;
    } finally {
      if (checking.get(thread.id) === controller) checking.delete(thread.id);
      deps.changed(thread.id);
    }
  }

  async function explain(noteId: string): Promise<Note> {
    const pending = explaining.get(noteId);
    if (pending !== undefined) return pending;
    const task = (async () => {
      const note = await store.note(noteId);
      if (note === null) throw new Error(`No note ${noteId}`);
      if (note.explanation !== null) return note;
      deps.changed(note.threadId);
      const config = await deps.config();
      const controller = new AbortController();
      const transcript = buildTranscript(await readEvents(note.threadId, controller.signal), config.contextCharacters);
      const startedAt = deps.now();
      const reply = await deps.complete(
        {
          system: EXPLAIN_SYSTEM,
          prompt: explainPrompt({ transcript, tag: note.tag, text: note.text }),
          timeoutMs: EXPLAIN_TIMEOUT_MS,
        },
        controller.signal,
      );
      const record = {
        threadId: note.threadId,
        at: startedAt,
        kind: "explain" as const,
        model: config.model,
        durationMs: deps.now() - startedAt,
        transcriptChars: transcript.length,
      };
      if (!reply.ok) {
        await store.recordCheck({ ...record, outcome: "error", usage: null, error: reply.message });
        throw new Error(reply.message);
      }
      await store.recordCheck({ ...record, outcome: "note", usage: reply.usage, error: null });
      return store.setExplanation(noteId, cleanExplanation(reply.text));
    })();
    explaining.set(noteId, task);
    try {
      return await task;
    } finally {
      explaining.delete(noteId);
      const note = await store.note(noteId).catch(() => null);
      if (note !== null) deps.changed(note.threadId);
    }
  }

  const ACTION_STATUS = { known: "known", dismiss: "dismissed", discussed: "discussed" } as const;

  return {
    check,
    explain,

    async onIdle({ thread }: PluginThreadEventPayloads["thread.idle"]): Promise<void> {
      try {
        const result = await check(thread, { force: false });
        if (result.ran) {
          bb.log.info(
            `check ${thread.id}: ${result.outcome}` +
              (result.usage === null ? "" : `, ${result.usage.inputTokens + result.usage.cacheReadInputTokens + result.usage.cacheCreationInputTokens} tokens in, ${result.usage.outputTokens} out`) +
              (result.error === null ? "" : `: ${result.error}`),
          );
        }
      } catch (error) {
        bb.log.warn(`check ${thread.id} failed: ${errorMessage(error)}`);
      }
    },

    /** A new turn makes the old note moot and a running check stale. */
    async onActive(threadId: string): Promise<void> {
      checking.get(threadId)?.abort();
      if ((await store.expireShown(threadId)) !== null) deps.changed(threadId);
    },

    async onGone(threadId: string): Promise<void> {
      checking.get(threadId)?.abort();
      await store.expireShown(threadId);
      await store.dropThread(threadId);
    },

    async act(noteId: string, action: NoteAction): Promise<Note> {
      const note = await store.resolve(noteId, ACTION_STATUS[action]);
      deps.changed(note.threadId);
      return note;
    },

    async state(threadId: string): Promise<ThreadState> {
      const note = await store.shownNote(threadId);
      let enabled = false;
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        enabled = skipReason(thread, await deps.config()) === null && (await isEnabled(thread));
      } catch {
        enabled = false;
      }
      return {
        threadId,
        enabled,
        checking: checking.has(threadId),
        note,
        explaining: note !== null && explaining.has(note.id),
      };
    },

    isChecking(threadId: string): boolean {
      return checking.has(threadId);
    },

    dispose(): void {
      for (const controller of checking.values()) controller.abort();
    },
  };
}

export type Checker = ReturnType<typeof createChecker>;

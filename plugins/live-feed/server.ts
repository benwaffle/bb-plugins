import type { BbPluginApi, PluginCliContext, PluginCliExecutionResult } from "@get-bb/plugin-sdk";
import { hostContract, hostSignals } from "./contract.js";
import { MAX_LINE_BYTES } from "./feed.js";
import { isRunName, relativeRunFile, requireRunName, THREAD_ID_PATTERN } from "./names.js";
import { LiveFeeds, type HostOps, type RunRecord, type RunStore } from "./runs.js";
import type { PageNote } from "./pages.js";

const KV_PREFIX = "run:";

const USAGE = `Usage: bb live <command> [options]

Send live updates from any script to a page shown inline in bb chat.

Commands:
  init <run> [--reset]   Create a run: live/<run>.jsonl for events and live/<run>.live.js for the page.
                         --reset empties the feed and issues a new key.
  page <run>             Put the run's client inline in each live/*.html that includes
                         <run>.live.js. Run it after writing the page; later key changes
                         and the frozen copy at the end of the run are inlined too.
  send <run> <json>...   Append one event per argument (a script can also append to the file).
  done <run> [<json>]    Append {"done":true}, merged with an optional JSON object.
  list                   List this thread's runs.
  status <run>           Show one run.
  revoke <run>           End a run now: its key stops working and the page keeps its final state.

Run names use a-z, 0-9 and "-", 1 to 64 characters. Run bb live inside a bb thread.`;

function kvStore(bb: BbPluginApi): RunStore {
  const key = (thread: string, run: string) => `${KV_PREFIX}${thread}:${run}`;
  return {
    get: (thread, run) => bb.storage.kv.get<RunRecord>(key(thread, run)),
    put: (record) => bb.storage.kv.set(key(record.thread, record.run), record),
    delete: (thread, run) => bb.storage.kv.delete(key(thread, run)),
    async list(thread) {
      const keys = await bb.storage.kv.list(thread === undefined ? KV_PREFIX : `${KV_PREFIX}${thread}:`);
      const records = await Promise.all(keys.map((name) => bb.storage.kv.get<RunRecord>(name)));
      return records.filter((record): record is RunRecord => record !== undefined);
    },
  };
}

function hostOps(client: ReturnType<typeof createHostClient>): HostOps {
  const target = (record: RunRecord) => ({ storageRoot: record.storageRoot, thread: record.thread, run: record.run });
  const on = (record: RunRecord) => ({ hostId: record.hostId });
  return {
    init: (record, args) => client.call("init", { ...target(record), ...args }, on(record)),
    append: async (record, lines) => {
      await client.call("append", { ...target(record), lines }, on(record));
    },
    writeClient: (record, source) => client.call("writeClient", { ...target(record), client: source }, on(record)),
    inlinePages: (record) => client.call("inlinePages", target(record), on(record)),
    read: (record, args) => client.call("read", { ...target(record), ...args }, on(record)),
    watch: async (record, args) => {
      await client.call("watch", { ...target(record), ...args }, on(record));
    },
    unwatch: async (record, watchId) => {
      await client.call("unwatch", { watchId }, on(record));
    },
  };
}

function createHostClient(bb: BbPluginApi) {
  return bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals });
}

const ok = (stdout: string): PluginCliExecutionResult => ({ exitCode: 0, stdout: `${stdout}\n`, stderr: "" });
/** `text` with control characters replaced, so a page name cannot send terminal escapes. */
function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}

function noteLines(notes: readonly PageNote[]): string[] {
  return notes.map(({ page, note }) => `${printable(page)}: ${printable(note)}`);
}

const fail = (stderr: string, exitCode = 1): PluginCliExecutionResult => ({ exitCode, stdout: "", stderr: `${stderr}\n` });

function describe(record: RunRecord, clients: number): string {
  const state =
    record.revokedAt !== null ? "ended" : record.doneAt !== null ? "finished (page still live)" : "live";
  return `${record.run}\t${state}\t${clients} page(s) connected\t${relativeRunFile(record.run, "feed")}`;
}

/** Each argument must be one JSON value that fits on one feed line. */
function feedLines(values: string[]): string[] {
  return values.map((value, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(`argument ${index + 1} is not JSON: ${value.slice(0, 80)}`);
    }
    const line = JSON.stringify(parsed);
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      throw new Error(`argument ${index + 1} is longer than ${MAX_LINE_BYTES} bytes`);
    }
    return line;
  });
}

export default async function liveFeedPlugin(bb: BbPluginApi): Promise<void> {
  const host = createHostClient(bb);
  const streamPath = `/api/v1/plugins/${encodeURIComponent(bb.pluginId)}/http/stream`;
  const feeds = new LiveFeeds({
    host: hostOps(host),
    store: kvStore(bb),
    streamPath,
    log: { info: (text) => bb.log.info(text), warn: (text) => bb.log.warn(text) },
  });

  host.experimental_onSignal("events", ({ payload }) => feeds.onSignal(payload));
  host.experimental_onSignal("watchError", ({ payload }) => feeds.onWatchError(payload.watchId, payload.message));
  host.experimental_onWorkerExit(({ hostId }) => {
    void feeds.rewatchHost(hostId);
  });

  // The one unauthenticated route. The per-run key in the query is the
  // capability; see LiveFeeds.openStream for the checks and limits.
  bb.http.route(
    "GET",
    "/stream",
    (context) => {
      const query = (name: string) => context.req.query(name) ?? null;
      const lastEventId = context.req.header("last-event-id") ?? query("after") ?? "0";
      const after = /^\d{1,15}$/.test(lastEventId) ? Number(lastEventId) : 0;
      const run = query("run");
      const thread = query("thread");
      return feeds.openStream({
        thread: thread !== null && THREAD_ID_PATTERN.test(thread) ? thread : null,
        run: run !== null && isRunName(run) ? run : null,
        key: query("key"),
        after,
      });
    },
    { auth: "none" },
  );

  bb.events.on("thread.archived", async ({ thread }) => {
    await feeds.revokeThread(thread.id, "thread archived");
  });
  bb.events.on("thread.deleted", async ({ thread }) => {
    await feeds.revokeThread(thread.id, "thread deleted");
  });

  bb.background.service("sweep", {
    async start(signal) {
      await feeds.sweep();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  });
  bb.background.schedule("sweep-expired", "17 * * * *", () => feeds.sweep());

  bb.onDispose(() => feeds.dispose());

  bb.cli.register({
    name: "live",
    summary: "Send live updates from scripts to an inline page",
    commands: [
      { name: "init", summary: "Create or reset a run", usage: "bb live init <run> [--reset]" },
      { name: "page", summary: "Put the run's client inline in its pages", usage: "bb live page <run>" },
      { name: "send", summary: "Append events to a run", usage: "bb live send <run> <json>..." },
      { name: "done", summary: "Mark a run finished", usage: "bb live done <run> [<json>]" },
      { name: "list", summary: "List this thread's runs", usage: "bb live list" },
      { name: "status", summary: "Show one run", usage: "bb live status <run>" },
      { name: "revoke", summary: "End a run now", usage: "bb live revoke <run>" },
    ],
    async run(argv, context) {
      try {
        return await runCli(argv, context);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  });

  async function runCli(argv: string[], context: PluginCliContext): Promise<PluginCliExecutionResult> {
    const [command, ...rest] = argv;
    if (command === undefined || command === "help" || command === "--help" || command === "-h") {
      return ok(USAGE);
    }
    const thread = context.threadId;
    if (thread === undefined) return fail("bb live needs a thread: run it from inside a bb thread.");

    switch (command) {
      case "init": {
        const reset = rest.includes("--reset");
        const names = rest.filter((arg) => arg !== "--reset");
        if (names.length !== 1) return fail("usage: bb live init <run> [--reset]", 2);
        const run = requireRunName(names[0]);
        const storage = await bb.sdk.threads.storageLocation({ threadId: thread });
        const { created, lines, pages, notes, previous } = await feeds.init({
          thread,
          run,
          hostId: storage.hostId,
          storageRoot: storage.storageRootPath,
          reset,
        });
        const feed = relativeRunFile(run, "feed");
        const client = relativeRunFile(run, "client");
        const state = created
          ? "created"
          : reset
            ? "reset (emptied, new key)"
            : `reopened with a new key (${lines} line(s) kept${previous?.revokedAt ? ", was ended" : ""})`;
        return ok(
          [
            `run "${run}" ${state}`,
            "",
            `feed:   $BB_THREAD_STORAGE/${feed}   (append one JSON value per line; {"done":true} ends the run)`,
            `client: $BB_THREAD_STORAGE/${client}   (include it from a page in live/)`,
            ...(pages.length > 0 ? [`pages updated with the new key: ${pages.map(printable).join(", ")}`] : []),
            ...noteLines(notes),
            "",
            `page ($BB_THREAD_STORAGE/live/${run}.html):`,
            `  <script src="${run}.live.js"></script>`,
            "  <script>bbLive.subscribe({ onEvent(data, { id, replay }) { /* draw */ }, onDone(data) {} });</script>",
            "",
            `then: bb live page ${run}   (puts the client inline so the page works in every bb client)`,
            `show it: ::inline-vis{source="thread-storage" file="live/${run}.html"}`,
          ].join("\n"),
        );
      }
      case "page": {
        const [name, ...extra] = rest;
        if (name === undefined || extra.length > 0) return fail("usage: bb live page <run>", 2);
        const run = requireRunName(name);
        const { pages, notes } = await feeds.inlinePages(thread, run);
        const summary =
          pages.length > 0
            ? `put ${run}'s client inline in ${pages.map(printable).join(", ")}`
            : `no page in live/ needed ${run}'s client inlined: none includes ${run}.live.js, or each already has its current client`;
        return ok([summary, ...noteLines(notes)].join("\n"));
      }
      case "send": {
        const [name, ...values] = rest;
        if (name === undefined || values.length === 0) return fail("usage: bb live send <run> <json>...", 2);
        const run = requireRunName(name);
        await feeds.append(thread, run, feedLines(values));
        return ok(`appended ${values.length} event(s) to ${run}`);
      }
      case "done": {
        const [name, extra, ...more] = rest;
        if (name === undefined || more.length > 0) return fail("usage: bb live done <run> [<json object>]", 2);
        const run = requireRunName(name);
        let fields: Record<string, unknown> = {};
        if (extra !== undefined) {
          const parsed: unknown = JSON.parse(extra);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return fail("bb live done takes a JSON object", 2);
          }
          fields = parsed as Record<string, unknown>;
        }
        await feeds.append(thread, run, feedLines([JSON.stringify({ ...fields, done: true })]));
        return ok(`marked ${run} done; its page stays live for 10 minutes, then keeps its final state`);
      }
      case "list": {
        const records = await feeds.list(thread);
        if (records.length === 0) return ok("no runs in this thread");
        return ok(records.map((record) => describe(record, feeds.clientsFor(thread, record.run))).join("\n"));
      }
      case "status": {
        const [name] = rest;
        if (name === undefined) return fail("usage: bb live status <run>", 2);
        const run = requireRunName(name);
        const record = await feeds.get(thread, run);
        if (record === undefined) return fail(`no run "${run}" in this thread`);
        return ok(describe(record, feeds.clientsFor(thread, run)));
      }
      case "revoke": {
        const [name] = rest;
        if (name === undefined) return fail("usage: bb live revoke <run>", 2);
        const run = requireRunName(name);
        const revoked = await feeds.revoke(thread, run, "revoked from the CLI");
        if (revoked === null) return ok(`${run} had already ended`);
        return ok([`ended ${run}; its page keeps its final state`, ...noteLines(revoked.notes)].join("\n"));
      }
      default:
        return fail(`unknown command "${command}"\n\n${USAGE}`, 2);
    }
  }
}

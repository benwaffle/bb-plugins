import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { EVENT_WINDOW, sameActivity, summarizeActivity, type ActivityEvent, type ActivityItem } from "./activity.js";
import { ACTIVITY_CHANNEL, LIMITS, QUIET_KEY, REALTIME_CHANNEL, TOOL_NAME, answerText } from "./channel.js";
import { rpcContract, toolParameters, type Activity, type Feed, type UserMessage } from "./contract.js";
import { createPromptReader, mergeFeed, type ConversationMessage } from "./feed.js";
import { quietInstructions } from "./instructions.js";
import { deliveredText, parseToolInput } from "./messages.js";
import { ROLE_KEY, ROLES, isRole, type Role } from "./role.js";
import { createStore } from "./store.js";

const CLI_NAME = "quiet-orchestrator";
const SKILL_NAME = "quiet-orchestrator";

type ThreadMessage = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["message"]>>["message"];
type ThreadEventRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>[number];

/** Workers listed per summary; a quiet thread with more shows only the count of these. */
const MAX_WORKERS = 50;

/**
 * How long one activity read may take. The line is a hint, so a read bb is
 * slow to answer is dropped rather than held for bb's own 75 second timeout.
 */
export const ACTIVITY_TIMEOUT_MS = 5_000;

class ActivityTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ActivityTimeout(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** bb's answer for a thread that is gone: deleted, or in a deleted project. */
function isNotFound(error: unknown): boolean {
  return /\b404\b|not found/iu.test(String(error));
}

function activityEvent(row: ThreadEventRow): ActivityEvent | null {
  if (row.type !== "item/started" && row.type !== "item/completed") return null;
  // bb's item union is wide and grows; the summary reads a few optional fields.
  const item = row.data.item as unknown as ActivityItem;
  return { type: row.type, turnId: row.scope.kind === "turn" ? row.scope.turnId : null, item };
}

function conversationMessage(message: ThreadMessage): ConversationMessage | null {
  if (message.kind !== "conversation") return null;
  const attachments = message.attachments;
  const count = attachments === null ? 0 : attachments.localFiles + attachments.localImages + attachments.webImages;
  if (message.role === "assistant") {
    return { id: message.id, role: "assistant", createdAt: message.createdAt, text: message.text, initiator: null, senderThreadId: null, attachments: count };
  }
  return {
    id: message.id,
    role: "user",
    createdAt: message.createdAt,
    text: message.text,
    initiator: message.initiator,
    senderThreadId: message.senderThreadId,
    attachments: count,
  };
}

export default function plugin(bb: BbPluginApi): void {
  const store = createStore(bb.storage.kv);
  /** Project instructions by project id, read once at load and kept current; `configure` is synchronous. */
  const projectInstructions = new Map<string, string>();
  const loaded = store
    .projectInstructions()
    .then((stored) => {
      for (const [projectId, text] of stored) projectInstructions.set(projectId, text);
    })
    .catch((error: unknown) => bb.log.warn(`could not read project instructions: ${String(error)}`));

  const changed = (threadId: string) => bb.realtime.publish(REALTIME_CHANNEL, { threadId });

  const reader = createPromptReader(
    {
      async userOutline(threadId) {
        const outline = await bb.sdk.threads.conversationOutline({ threadId, role: "user" });
        return outline.items.map((item) => ({ id: item.id, messageSeq: item.messageSeq }));
      },
      async message(threadId, seq) {
        const read = await bb.sdk.threads.message({ threadId, seq });
        return conversationMessage(read.message);
      },
    },
    { load: (threadId) => store.promptIndex(threadId), save: (threadId, index) => store.setPromptIndex(threadId, index) },
    {
      filled: changed,
      failed: (threadId, error) => bb.log.warn(`could not read the earlier messages of ${threadId}: ${String(error)}`),
    },
  );

  /** The last activity line published per quiet thread. */
  const activities = new Map<string, Activity | null>();
  /** Threads whose activity is being read, and whether another read was asked for meanwhile. */
  const reading = new Map<string, { again: boolean }>();

  async function readActivity(threadId: string): Promise<Activity | null> {
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.status === "active") {
      const rows = await bb.sdk.threads.events.list({ threadId, types: ["item/started", "item/completed"], order: "desc", limit: EVENT_WINDOW });
      const events = rows.map(activityEvent).filter((event) => event !== null);
      return summarizeActivity({ active: true, events, workers: [] });
    }
    const children = await bb.sdk.threads.list({ parentThreadId: threadId, archived: false, limit: MAX_WORKERS });
    const workers = children.filter((child) => child.status === "active" && child.archivedAt === null).map((child) => ({ title: child.title }));
    return summarizeActivity({ active: false, events: [], workers });
  }

  /**
   * A quiet thread's activity, or the last line known for it when the read
   * fails or is slow. A thread bb no longer has drops its line; nothing here
   * throws, so the activity never holds up anything else.
   */
  async function boundedActivity(threadId: string): Promise<Activity | null> {
    try {
      const next = await withTimeout(readActivity(threadId), ACTIVITY_TIMEOUT_MS);
      activities.set(threadId, next);
      return next;
    } catch (error) {
      if (isNotFound(error)) {
        forgetThread(threadId);
        return null;
      }
      if (error instanceof ActivityTimeout) bb.log.debug(`activity of ${threadId}: ${error.message}`);
      else bb.log.warn(`could not read the activity of ${threadId}: ${String(error)}`);
      return activities.get(threadId) ?? null;
    }
  }

  function forgetThread(threadId: string): void {
    activities.delete(threadId);
    quietThreads.delete(threadId);
  }

  /** Reads a quiet thread's activity and publishes it when it changed; reads asked for during a read run once after it. */
  function updateActivity(threadId: string): void {
    const running = reading.get(threadId);
    if (running !== undefined) {
      running.again = true;
      return;
    }
    const state = { again: false };
    reading.set(threadId, state);
    void (async () => {
      do {
        state.again = false;
        try {
          if (!(await knownQuiet(threadId))) {
            activities.delete(threadId);
            break;
          }
          const known = activities.has(threadId);
          const previous = activities.get(threadId) ?? null;
          const next = await boundedActivity(threadId);
          if (activities.has(threadId) && (!known || !sameActivity(previous, next))) bb.realtime.publish(ACTIVITY_CHANNEL, { threadId, activity: next });
        } catch (error) {
          if (isNotFound(error)) forgetThread(threadId);
          else bb.log.warn(`could not read whether ${threadId} is quiet: ${String(error)}`);
        }
      } while (state.again);
      reading.delete(threadId);
    })();
  }

  /** A thread changed: update its own line, and its parent's when it is a worker. */
  function threadChanged(thread: { id: string; parentThreadId: string | null }): void {
    updateActivity(thread.id);
    if (thread.parentThreadId !== null) updateActivity(thread.parentThreadId);
  }

  /** Whether each thread read so far is quiet, so bb's events for other threads cost no request each. */
  const quietThreads = new Map<string, boolean>();

  async function isQuiet(threadId: string): Promise<boolean> {
    const metadata = await bb.sdk.threads.getPluginMetadata({ threadId, pluginId: bb.pluginId });
    const quiet = metadata[QUIET_KEY] === true;
    quietThreads.set(threadId, quiet);
    return quiet;
  }

  /** `isQuiet` from the last read; quiet mode changes through this plugin, which keeps the map current. */
  async function knownQuiet(threadId: string): Promise<boolean> {
    return quietThreads.get(threadId) ?? (await isQuiet(threadId));
  }

  async function setQuiet(threadId: string, quiet: boolean): Promise<void> {
    await bb.sdk.threads.updatePluginMetadata(
      quiet
        ? { threadId, pluginId: bb.pluginId, set: { [QUIET_KEY]: true } }
        : { threadId, pluginId: bb.pluginId, remove: [QUIET_KEY] },
    );
    quietThreads.set(threadId, quiet);
    changed(threadId);
  }

  async function roleOf(threadId: string): Promise<Role> {
    const metadata = await bb.sdk.threads.getPluginMetadata({ threadId, pluginId: bb.pluginId });
    return metadata[ROLE_KEY] === "coordinator" ? "coordinator" : "none";
  }

  /** The role lives beside quiet mode, so turning quiet mode off and on keeps it. `none` removes the key. */
  async function setRole(threadId: string, role: Role): Promise<void> {
    await bb.sdk.threads.updatePluginMetadata(
      role === "coordinator"
        ? { threadId, pluginId: bb.pluginId, set: { [ROLE_KEY]: "coordinator" } }
        : { threadId, pluginId: bb.pluginId, remove: [ROLE_KEY] },
    );
    changed(threadId);
  }

  async function feed(threadId: string): Promise<Feed> {
    const quiet = await isQuiet(threadId);
    if (!quiet) return { threadId, quiet, entries: [], truncated: false, otherUserIds: [] };
    const [{ prompts, otherIds, truncated: promptsTruncated }, messages] = await Promise.all([reader.prompts(threadId), store.messages(threadId)]);
    const { entries, truncated } = mergeFeed(prompts, messages);
    return { threadId, quiet, entries, truncated: truncated || promptsTruncated, otherUserIds: otherIds };
  }

  async function answer(threadId: string, messageId: string, option: string): Promise<UserMessage> {
    const message = (await store.messages(threadId)).find((entry) => entry.id === messageId);
    if (message === undefined || message.kind !== "decision") throw new Error(`No decision ${messageId} in ${threadId}`);
    if (!message.options.includes(option)) throw new Error(`"${option}" is not one of the options`);
    if (message.answer !== null) {
      if (message.answer === option) return message;
      throw new Error(`Already answered: ${message.answer}`);
    }
    await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", text: answerText(message.text, option), mentions: [] }] });
    const answered = { ...message, answer: option };
    await store.update(answered);
    changed(threadId);
    return answered;
  }

  bb.agents.registerTool({
    name: TOOL_NAME,
    description:
      "Show a message to the user in this quiet thread. Your replies, tool calls, and messages from other threads are hidden from the user; only what you send with this tool is shown. Supports markdown, a decision question with options, a status card, and a small HTML block.",
    presentation: { label: { pending: "Sending a message to you", completed: "Sent a message to you" } },
    experimental_alwaysListed: true,
    parameters: toolParameters,
    async execute(input, ctx) {
      if (!(await isQuiet(ctx.threadId))) {
        return {
          content: [{ type: "text", text: "Quiet mode is off for this thread, so the user reads your replies directly. Reply normally; nothing was sent." }],
          isError: true,
        };
      }
      const parsed = parseToolInput(input, { id: `qm_${randomUUID().replaceAll("-", "").slice(0, 12)}`, threadId: ctx.threadId, createdAt: Date.now() });
      if (!parsed.ok) return { content: [{ type: "text", text: parsed.error }], isError: true };
      await store.add(parsed.message);
      changed(ctx.threadId);
      return deliveredText(parsed.message);
    },
  });

  // Only quiet threads get anything from this plugin: the tool, the skill, and
  // the instructions, with the coordinator role in them when the thread has it.
  // Other threads get an empty selection, whatever their role says. bb reads
  // this when a provider session starts, so turning quiet mode or the role off
  // changes the thread's next session.
  bb.agents.configure((context) => {
    if (context.pluginMetadata[QUIET_KEY] !== true) return { tools: [], skills: [] };
    const role: Role = context.pluginMetadata[ROLE_KEY] === "coordinator" ? "coordinator" : "none";
    return { tools: [TOOL_NAME], skills: [SKILL_NAME], instructions: quietInstructions(projectInstructions.get(context.project.id) ?? null, role) };
  });

  bb.rpc.register(rpcContract, {
    feed: ({ threadId }) => feed(threadId),
    async activity({ threadId }) {
      const quiet = await withTimeout(knownQuiet(threadId), ACTIVITY_TIMEOUT_MS).catch(() => false);
      return { threadId, activity: quiet ? await boundedActivity(threadId) : null };
    },
    async quietThreads({ threadIds }) {
      if (threadIds.length === 0) return { quiet: [] };
      const listed = await bb.sdk.threads.experimental_listPluginMetadata({ pluginId: bb.pluginId, threadIds });
      for (const entry of listed.threads) quietThreads.set(entry.threadId, entry.metadata[QUIET_KEY] === true);
      return { quiet: listed.threads.filter((entry) => entry.metadata[QUIET_KEY] === true).map((entry) => entry.threadId) };
    },
    async setQuiet({ threadId, quiet }) {
      await setQuiet(threadId, quiet);
      return { threadId, quiet };
    },
    async coordinatorThreads({ threadIds }) {
      if (threadIds.length === 0) return { coordinator: [] };
      const listed = await bb.sdk.threads.experimental_listPluginMetadata({ pluginId: bb.pluginId, threadIds });
      return { coordinator: listed.threads.filter((entry) => entry.metadata[ROLE_KEY] === "coordinator").map((entry) => entry.threadId) };
    },
    async setRole({ threadId, role }) {
      await setRole(threadId, role);
      return { threadId, role };
    },
    answer: ({ threadId, messageId, option }) => answer(threadId, messageId, option),
  });

  // bb sends at most one of these a second per thread while it records events.
  bb.events.on("experimental_thread.events", ({ thread }) => threadChanged(thread));
  bb.events.on("thread.active", ({ thread }) => threadChanged(thread));
  bb.events.on("thread.idle", ({ thread }) => threadChanged(thread));
  bb.events.on("thread.failed", ({ thread }) => threadChanged(thread));
  bb.events.on("thread.archived", ({ thread }) => threadChanged(thread));

  bb.events.on("thread.deleted", async ({ thread }) => {
    forgetThread(thread.id);
    reader.forget(thread.id);
    await store.deleteThread(thread.id);
  });

  const json = { json: { type: "boolean", description: "Print JSON" } } as const;
  const threadPositional = [{ name: "thread", description: "Thread id; defaults to the thread running the command" }] as const;

  function threadOf(given: string | undefined, current: string | undefined): string {
    const threadId = given ?? current;
    if (threadId === undefined) {
      throw new PluginCliError("Give a thread id", { code: "missing_thread", hint: `bb ${CLI_NAME} on <threadId>` });
    }
    return threadId;
  }

  async function projectOf(given: string | undefined, current: string | undefined, threadId: string | undefined): Promise<string> {
    if (given !== undefined) return given;
    if (current !== undefined) return current;
    if (threadId !== undefined) return (await bb.sdk.threads.get({ threadId })).projectId;
    throw new PluginCliError("Give a project id", { code: "missing_project", hint: `bb ${CLI_NAME} instructions show --project <projectId>` });
  }

  function parseRole(value: string): Role {
    if (isRole(value)) return value;
    throw new PluginCliError(`Unknown role "${value}"`, { code: "bad_role", hint: `Use one of: ${ROLES.join(", ")}` });
  }

  const roleNote =
    "The agent gets the new role when its provider session next starts or resumes; a session already running keeps the instructions it started with.";

  const modeNote =
    "The agent gets send_user_message and the quiet-mode instructions when its session next starts; a session already running keeps what it started with, so use `bb quiet-orchestrator new` to start a thread quiet from its first turn.";

  bb.cli.register(
    defineCli({
      name: CLI_NAME,
      summary: "Projects: coordinator threads that delegate to workers, and quiet threads that hide the agent's work and show only your messages and its reports",
      commands: {
        on: cliCommand({
          summary: "Turn quiet mode on for a thread",
          positionals: threadPositional,
          options: json,
          async run(input, ctx) {
            const threadId = threadOf(input.positionals.thread, ctx.threadId);
            await setQuiet(threadId, true);
            return { exitCode: 0, stdout: input.options.json ? `${JSON.stringify({ threadId, quiet: true })}\n` : `Quiet mode is on for ${threadId}. ${modeNote}\n` };
          },
        }),
        new: cliCommand({
          summary: "Start a coordinator thread: quiet mode and the coordinator role on from its first turn, in the same environment and provider as another thread",
          description:
            "Quiet mode and the role reach an agent when its session starts, so a thread created here has send_user_message and the coordinator role from the first message. --role none starts a quiet thread with no role. The new thread reuses the --like thread's environment and provider; it defaults to the thread running the command.",
          positionals: [{ name: "prompt", description: "The first message", required: true, variadic: true }],
          options: {
            ...json,
            like: { type: "string", description: "Thread whose environment and provider the new thread uses; defaults to the current thread" },
            title: { type: "string", description: "Thread title" },
            model: { type: "string", description: "Model id; defaults to the provider's default" },
            parent: { type: "boolean", description: "Make the --like thread its parent" },
            role: { type: "string", description: "coordinator (default): delegate the work to worker threads and report outcomes; none: quiet mode only" },
          },
          async run(input, ctx) {
            const role = parseRole(input.options.role ?? "coordinator");
            const like = await bb.sdk.threads.get({ threadId: threadOf(input.options.like, ctx.threadId) });
            if (like.environmentId === null) {
              throw new PluginCliError(`${like.id} has no environment to reuse`, { code: "no_environment", hint: "Pass --like with a thread that runs in a workspace" });
            }
            const prompt = [input.positionals.prompt].flat().join(" ").trim();
            const thread = await bb.sdk.threads.spawn({
              projectId: like.projectId,
              environment: { type: "reuse", environmentId: like.environmentId },
              providerId: like.providerId,
              prompt,
              pluginMetadata: role === "coordinator" ? { [QUIET_KEY]: true, [ROLE_KEY]: "coordinator" } : { [QUIET_KEY]: true },
              ...(input.options.title === undefined ? {} : { title: input.options.title }),
              ...(input.options.model === undefined ? {} : { model: input.options.model }),
              ...(input.options.parent === true ? { parentThreadId: like.id } : {}),
            });
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify({ threadId: thread.id, quiet: true, role })}\n` };
            return { exitCode: 0, stdout: role === "coordinator" ? `Started coordinator thread ${thread.id}\n` : `Started quiet thread ${thread.id}\n` };
          },
        }),
        off: cliCommand({
          summary: "Turn quiet mode off for a thread; its agent output shows again",
          positionals: threadPositional,
          options: json,
          async run(input, ctx) {
            const threadId = threadOf(input.positionals.thread, ctx.threadId);
            await setQuiet(threadId, false);
            return { exitCode: 0, stdout: input.options.json ? `${JSON.stringify({ threadId, quiet: false })}\n` : `Quiet mode is off for ${threadId}.\n` };
          },
        }),
        status: cliCommand({
          summary: "Whether a thread is quiet, and how many messages its agent has sent you",
          positionals: threadPositional,
          options: json,
          async run(input, ctx) {
            const threadId = threadOf(input.positionals.thread, ctx.threadId);
            const quiet = await isQuiet(threadId);
            const messages = await store.messages(threadId);
            const open = messages.filter((message) => message.kind === "decision" && message.answer === null).length;
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify({ threadId, quiet, messages: messages.length, openDecisions: open })}\n` };
            return { exitCode: 0, stdout: `${threadId}: quiet mode ${quiet ? "on" : "off"}, ${messages.length} message(s) sent to you, ${open} open decision(s)\n` };
          },
        }),
        messages: cliCommand({
          summary: "List the messages a thread's agent sent you, oldest first",
          positionals: threadPositional,
          options: { ...json, limit: { type: "integer", min: 1, max: 300, description: "Newest messages to print (default 20)" } },
          async run(input, ctx) {
            const threadId = threadOf(input.positionals.thread, ctx.threadId);
            const messages = (await store.messages(threadId)).slice(-(input.options.limit ?? 20));
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify(messages)}\n` };
            if (messages.length === 0) return { exitCode: 0, stdout: "No messages\n" };
            const lines = messages.map((message) => {
              const when = new Date(message.createdAt).toISOString();
              const head = message.kind === "status" ? `${message.title} [${message.tone}] ` : message.kind === "html" && message.title ? `${message.title} ` : "";
              const tail = message.kind === "decision" ? ` (options: ${message.options.join(" | ")}; answer: ${message.answer ?? "none yet"})` : "";
              const text = message.text.length > 300 ? `${message.text.slice(0, 299)}…` : message.text;
              return `${message.id} ${when} ${message.kind}: ${head}${text.replace(/\s+/gu, " ")}${tail}`;
            });
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        answer: cliCommand({
          summary: "Answer a decision message, as clicking its option would",
          positionals: [
            { name: "message", description: "The decision's message id (qm_...)", required: true },
            { name: "option", description: "The option's exact text", required: true },
          ],
          options: { ...json, thread: { type: "string", description: "Thread id; defaults to the thread running the command" } },
          async run(input, ctx) {
            const threadId = threadOf(input.options.thread, ctx.threadId);
            const answered = await answer(threadId, input.positionals.message, input.positionals.option);
            return { exitCode: 0, stdout: input.options.json ? `${JSON.stringify(answered)}\n` : `Answered ${answered.id}: ${input.positionals.option}\n` };
          },
        }),
        "role show": cliCommand({
          summary: "Print a thread's role: coordinator or none",
          positionals: threadPositional,
          options: json,
          async run(input, ctx) {
            const threadId = threadOf(input.positionals.thread, ctx.threadId);
            const [role, quiet] = await Promise.all([roleOf(threadId), isQuiet(threadId)]);
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify({ threadId, role, quiet })}\n` };
            const note = role === "coordinator" && !quiet ? " (inactive: quiet mode is off, and the role applies only to quiet threads)" : "";
            return { exitCode: 0, stdout: `${threadId}: role ${role}${note}\n` };
          },
        }),
        "role set": cliCommand({
          summary: "Set a thread's role: coordinator delegates the work to worker threads, none is quiet mode only",
          positionals: [{ name: "role", description: "coordinator or none", required: true }, ...threadPositional],
          options: json,
          async run(input, ctx) {
            const role = parseRole(input.positionals.role);
            const threadId = threadOf(input.positionals.thread, ctx.threadId);
            await setRole(threadId, role);
            const quiet = await isQuiet(threadId);
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify({ threadId, role, quiet })}\n` };
            const note = role === "coordinator" && !quiet ? ` Quiet mode is off for this thread, and the role applies only to quiet threads: run \`bb ${CLI_NAME} on ${threadId}\`.` : "";
            return { exitCode: 0, stdout: `Role of ${threadId} is ${role}. ${roleNote}${note}\n` };
          },
        }),
        "instructions show": cliCommand({
          summary: "Print a project's standing instructions for its quiet threads",
          options: { ...json, project: { type: "string", description: "Project id; defaults to the current project" } },
          async run(input, ctx) {
            await loaded;
            const projectId = await projectOf(input.options.project, ctx.projectId, ctx.threadId);
            const text = projectInstructions.get(projectId) ?? null;
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify({ projectId, instructions: text })}\n` };
            return { exitCode: 0, stdout: text === null ? `No instructions for ${projectId}\n` : `${text}\n` };
          },
        }),
        "instructions set": cliCommand({
          summary: "Set a project's standing instructions for its quiet threads",
          positionals: [{ name: "text", description: "The instructions; quote them, or pass \"$(cat file.md)\"", required: true, variadic: true }],
          options: { ...json, project: { type: "string", description: "Project id; defaults to the current project" } },
          async run(input, ctx) {
            await loaded;
            const projectId = await projectOf(input.options.project, ctx.projectId, ctx.threadId);
            const text = [input.positionals.text].flat().join(" ").trim();
            if (text.length === 0) throw new PluginCliError("Instructions are empty", { code: "empty", hint: `bb ${CLI_NAME} instructions clear` });
            if (text.length > LIMITS.projectInstructions) {
              throw new PluginCliError(`Instructions are ${text.length} characters; the limit is ${LIMITS.projectInstructions}`, { code: "too_long" });
            }
            await store.setProjectInstructions(projectId, text);
            projectInstructions.set(projectId, text);
            return { exitCode: 0, stdout: input.options.json ? `${JSON.stringify({ projectId, instructions: text })}\n` : `Set instructions for quiet threads in ${projectId}. ${modeNote}\n` };
          },
        }),
        "instructions clear": cliCommand({
          summary: "Remove a project's standing instructions for its quiet threads",
          options: { ...json, project: { type: "string", description: "Project id; defaults to the current project" } },
          async run(input, ctx) {
            await loaded;
            const projectId = await projectOf(input.options.project, ctx.projectId, ctx.threadId);
            await store.setProjectInstructions(projectId, null);
            projectInstructions.delete(projectId);
            return { exitCode: 0, stdout: input.options.json ? `${JSON.stringify({ projectId, instructions: null })}\n` : `Cleared instructions for ${projectId}\n` };
          },
        }),
      },
    }),
  );
}

import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import {
  noteSchema,
  overridesSchema,
  usageSchema,
  type Note,
  type NoteStatus,
  type Overrides,
  type Usage,
} from "./contract.js";
import { normalizeTopic } from "./prompt.js";
import { z } from "zod";

/** Notes kept, newest first; the oldest fall off. */
export const MAX_NOTES = 60;
/** Topics marked known, newest first. */
export const MAX_KNOWN = 100;
/** Check and explain requests kept for `status` and cost figures. */
export const MAX_CHECKS = 100;
/** Recent notes sent back with each check so it does not repeat them. */
export const RECENT_NOTES_IN_PROMPT = 20;

const KEYS = {
  notes: "notes",
  known: "known",
  checks: "checks",
  overrides: "overrides",
  seen: (threadId: string) => `seen/${threadId}`,
} as const;

export const knownTopicSchema = z
  .object({ topic: z.string(), text: z.string(), at: z.number() })
  .strict();
export type KnownTopic = z.infer<typeof knownTopicSchema>;

export const checkRecordSchema = z
  .object({
    threadId: z.string(),
    at: z.number(),
    kind: z.enum(["check", "explain"]),
    /**
     * `duplicate`: the model raised a topic already known or recent.
     * `stale`: a new turn started before the reply came back.
     */
    outcome: z.enum(["note", "none", "duplicate", "stale", "error"]),
    model: z.string(),
    durationMs: z.number(),
    /** Characters of transcript sent. */
    transcriptChars: z.number(),
    usage: usageSchema.nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type CheckRecord = z.infer<typeof checkRecordSchema>;

function parseList<T>(schema: z.ZodType<T>, value: unknown): T[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const parsed = schema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

function stem(word: string): string {
  return word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word;
}

const STOP_WORDS = new Set(["a", "an", "the", "can", "may", "could", "of", "to", "in", "on", "is", "be", "and", "or", "for"]);

function topicWords(topic: string): Set<string> {
  return new Set(
    normalizeTopic(topic)
      .split(" ")
      .filter((word) => word.length > 0 && !STOP_WORDS.has(word))
      .map(stem),
  );
}

/**
 * Whether two topic labels name the same concern: equal after normalizing, or
 * sharing at least 60% of their meaningful words.
 */
export function sameTopic(a: string, b: string): boolean {
  if (normalizeTopic(a) === normalizeTopic(b)) return true;
  const left = topicWords(a);
  const right = topicWords(b);
  if (left.size === 0 || right.size === 0) return false;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / new Set([...left, ...right]).size >= 0.6;
}

export interface Effective {
  readonly enabled: boolean;
  readonly source: "thread" | "project" | "global";
}

/** A thread override wins over a project override, which wins over the global setting. */
export function effectiveEnabled(
  overrides: Overrides,
  globalEnabled: boolean,
  threadId: string,
  projectId: string,
): Effective {
  const thread = overrides.threads[threadId];
  if (thread !== undefined) return { enabled: thread, source: "thread" };
  const project = overrides.projects[projectId];
  if (project !== undefined) return { enabled: project, source: "project" };
  return { enabled: globalEnabled, source: "global" };
}

export function createStore(kv: PluginKvStorage, now: () => number = Date.now) {
  // Every write is read-modify-write on one key, so writes run one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task, task);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function notes(): Promise<Note[]> {
    return parseList(noteSchema, await kv.get(KEYS.notes));
  }
  async function known(): Promise<KnownTopic[]> {
    return parseList(knownTopicSchema, await kv.get(KEYS.known));
  }
  async function checks(): Promise<CheckRecord[]> {
    return parseList(checkRecordSchema, await kv.get(KEYS.checks));
  }
  async function overrides(): Promise<Overrides> {
    const parsed = overridesSchema.safeParse(await kv.get(KEYS.overrides));
    return parsed.success ? parsed.data : { projects: {}, threads: {} };
  }

  async function updateNote(noteId: string, change: (note: Note) => Note): Promise<Note> {
    return serialized(async () => {
      const list = await notes();
      const index = list.findIndex((note) => note.id === noteId);
      const current = list[index];
      if (current === undefined) throw new Error(`No note ${noteId}`);
      const next = change(current);
      list[index] = next;
      await kv.set(KEYS.notes, list);
      return next;
    });
  }

  return {
    notes,
    known,
    checks,
    overrides,

    async note(noteId: string): Promise<Note | null> {
      return (await notes()).find((note) => note.id === noteId) ?? null;
    },

    /** The note on screen for a thread, if any. */
    async shownNote(threadId: string): Promise<Note | null> {
      return (await notes()).find((note) => note.threadId === threadId && note.status === "shown") ?? null;
    },

    /** Whether a topic was marked known or raised recently. */
    async isRepeat(topic: string): Promise<boolean> {
      const [knownTopics, recent] = await Promise.all([known(), notes()]);
      return (
        knownTopics.some((entry) => sameTopic(entry.topic, topic)) ||
        recent.some((note) => sameTopic(note.topic, topic))
      );
    },

    /** What a check is told about so it does not repeat itself. */
    async promptMemory(): Promise<{
      knownTopics: string[];
      recentNotes: { topic: string; text: string }[];
    }> {
      const [knownTopics, recent] = await Promise.all([known(), notes()]);
      return {
        knownTopics: knownTopics.map((entry) => entry.topic),
        recentNotes: recent
          .slice(0, RECENT_NOTES_IN_PROMPT)
          .map((note) => ({ topic: note.topic, text: note.text })),
      };
    },

    /** Adds a note on screen; an older note on screen for the thread expires. */
    async addNote(note: Note): Promise<Note> {
      return serialized(async () => {
        const list = (await notes()).map((entry) =>
          entry.threadId === note.threadId && entry.status === "shown"
            ? { ...entry, status: "expired" as const }
            : entry,
        );
        await kv.set(KEYS.notes, [note, ...list].slice(0, MAX_NOTES));
        return note;
      });
    },

    async setExplanation(noteId: string, explanation: string): Promise<Note> {
      return updateNote(noteId, (note) => ({ ...note, explanation }));
    },

    /**
     * Answers a note. `known` and `discussed` also remember its topic, so
     * later checks leave it alone for good.
     */
    async resolve(noteId: string, status: Exclude<NoteStatus, "shown">): Promise<Note> {
      const note = await updateNote(noteId, (current) => ({ ...current, status }));
      if (status === "known" || status === "discussed") {
        await serialized(async () => {
          const list = (await known()).filter((entry) => !sameTopic(entry.topic, note.topic));
          await kv.set(
            KEYS.known,
            [{ topic: note.topic, text: note.text, at: now() }, ...list].slice(0, MAX_KNOWN),
          );
        });
      }
      return note;
    },

    /** Expires whatever note a thread has on screen. */
    async expireShown(threadId: string): Promise<Note | null> {
      const shown = (await notes()).find((note) => note.threadId === threadId && note.status === "shown");
      return shown === undefined ? null : updateNote(shown.id, (note) => ({ ...note, status: "expired" }));
    },

    /**
     * Forgets a topic (or a note id): it leaves the known list and the recent
     * notes, so a later check may raise it again. Returns how many went.
     */
    async forget(target: string): Promise<number> {
      return serialized(async () => {
        const [knownTopics, recent] = await Promise.all([known(), notes()]);
        const byId = recent.find((note) => note.id === target);
        const topic = byId?.topic ?? target;
        const keptKnown = knownTopics.filter((entry) => !sameTopic(entry.topic, topic));
        const keptNotes = recent.filter(
          (note) => note.status === "shown" || !sameTopic(note.topic, topic),
        );
        await kv.set(KEYS.known, keptKnown);
        await kv.set(KEYS.notes, keptNotes);
        return knownTopics.length - keptKnown.length + recent.length - keptNotes.length;
      });
    },

    async forgetAll(): Promise<number> {
      return serialized(async () => {
        const [knownTopics, recent] = await Promise.all([known(), notes()]);
        await kv.set(KEYS.known, []);
        await kv.set(KEYS.notes, []);
        return knownTopics.length + recent.length;
      });
    },

    async recordCheck(entry: CheckRecord): Promise<void> {
      await serialized(async () => {
        await kv.set(KEYS.checks, [entry, ...(await checks())].slice(0, MAX_CHECKS));
      });
    },

    async setOverride(scope: "thread" | "project", id: string, enabled: boolean | null): Promise<Overrides> {
      return serialized(async () => {
        const current = await overrides();
        const key = scope === "thread" ? "threads" : "projects";
        const next = { ...current[key] };
        if (enabled === null) delete next[id];
        else next[id] = enabled;
        const result = { ...current, [key]: next };
        await kv.set(KEYS.overrides, result);
        return result;
      });
    },

    async dropThread(threadId: string): Promise<void> {
      await serialized(async () => {
        const current = await overrides();
        if (current.threads[threadId] !== undefined) {
          const threads = { ...current.threads };
          delete threads[threadId];
          await kv.set(KEYS.overrides, { ...current, threads });
        }
        await kv.delete(KEYS.seen(threadId));
      });
    },

    async lastCheckedSeq(threadId: string): Promise<number> {
      const value = await kv.get<unknown>(KEYS.seen(threadId));
      return typeof value === "number" ? value : 0;
    },

    async setLastCheckedSeq(threadId: string, seq: number): Promise<void> {
      await kv.set(KEYS.seen(threadId), seq);
    },
  };
}

export type Store = ReturnType<typeof createStore>;

export function sumUsage(records: readonly CheckRecord[]): Usage & { count: number } {
  const total = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUsd: 0, count: 0 };
  for (const entry of records) {
    if (entry.usage === null) continue;
    total.count += 1;
    total.inputTokens += entry.usage.inputTokens;
    total.outputTokens += entry.usage.outputTokens;
    total.cacheReadInputTokens += entry.usage.cacheReadInputTokens;
    total.cacheCreationInputTokens += entry.usage.cacheCreationInputTokens;
    total.costUsd += entry.usage.costUsd;
  }
  return total;
}

import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { userMessageSchema, userPromptSchema, type UserMessage } from "./contract.js";
import type { PromptIndex } from "./feed.js";

/** Messages kept per thread; the oldest are deleted past this. */
export const MAX_MESSAGES_PER_THREAD = 300;

const KEYS = {
  messagePrefix: (threadId: string) => `msg/${threadId}/`,
  message: (threadId: string, createdAt: number, id: string) =>
    `msg/${threadId}/${String(createdAt).padStart(15, "0")}-${id}`,
  prompts: (threadId: string) => `prompts/${threadId}`,
  projectPrefix: "project/",
  project: (projectId: string) => `project/${projectId}`,
} as const;

const promptIndexSchema = z.record(z.string(), userPromptSchema.nullable());

export interface Store {
  /** The thread's messages, oldest first. */
  messages(threadId: string): Promise<UserMessage[]>;
  add(message: UserMessage): Promise<void>;
  /** Replaces a stored message with the same id; returns false when there is none. */
  update(message: UserMessage): Promise<boolean>;
  /** What the feed has read of the thread's user-role messages, or null when nothing is stored or it does not parse. */
  promptIndex(threadId: string): Promise<PromptIndex | null>;
  setPromptIndex(threadId: string, index: PromptIndex): Promise<void>;
  deleteThread(threadId: string): Promise<void>;
  projectInstructions(): Promise<Map<string, string>>;
  setProjectInstructions(projectId: string, text: string | null): Promise<void>;
}

export function createStore(kv: PluginKvStorage): Store {
  async function keyed(threadId: string): Promise<{ key: string; message: UserMessage }[]> {
    const keys = (await kv.list(KEYS.messagePrefix(threadId))).sort();
    const rows = await Promise.all(
      keys.map(async (key) => {
        const parsed = userMessageSchema.safeParse(await kv.get(key));
        return parsed.success ? { key, message: parsed.data } : null;
      }),
    );
    return rows.filter((row) => row !== null);
  }

  return {
    async messages(threadId) {
      return (await keyed(threadId)).map((row) => row.message);
    },
    async add(message) {
      await kv.set(KEYS.message(message.threadId, message.createdAt, message.id), message);
      const keys = (await kv.list(KEYS.messagePrefix(message.threadId))).sort();
      const excess = keys.length - MAX_MESSAGES_PER_THREAD;
      if (excess > 0) await Promise.all(keys.slice(0, excess).map((key) => kv.delete(key)));
    },
    async update(message) {
      const key = KEYS.message(message.threadId, message.createdAt, message.id);
      const current = userMessageSchema.safeParse(await kv.get(key));
      if (!current.success || current.data.id !== message.id) return false;
      await kv.set(key, message);
      return true;
    },
    async promptIndex(threadId) {
      const parsed = promptIndexSchema.safeParse(await kv.get(KEYS.prompts(threadId)));
      return parsed.success ? parsed.data : null;
    },
    async setPromptIndex(threadId, index) {
      await kv.set(KEYS.prompts(threadId), index);
    },
    async deleteThread(threadId) {
      const keys = await kv.list(KEYS.messagePrefix(threadId));
      await Promise.all([...keys, KEYS.prompts(threadId)].map((key) => kv.delete(key)));
    },
    async projectInstructions() {
      const keys = await kv.list(KEYS.projectPrefix);
      const entries = await Promise.all(
        keys.map(async (key) => {
          const value = await kv.get<unknown>(key);
          return typeof value === "string" && value.trim().length > 0 ? ([key.slice(KEYS.projectPrefix.length), value] as const) : null;
        }),
      );
      return new Map(entries.filter((entry) => entry !== null));
    },
    async setProjectInstructions(projectId, text) {
      if (text === null || text.trim().length === 0) await kv.delete(KEYS.project(projectId));
      else await kv.set(KEYS.project(projectId), text.trim());
    },
  };
}

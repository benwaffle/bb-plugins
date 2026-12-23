import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { KINDS, LIMITS, TONES } from "./channel.js";
import { ROLES } from "./role.js";

export const toneSchema = z.enum(TONES);

export const statusItemSchema = z
  .object({
    label: z.string().min(1).max(LIMITS.itemLabel),
    tone: toneSchema.nullable(),
    note: z.string().max(LIMITS.itemNote).nullable(),
  })
  .strict();
export type StatusItem = z.infer<typeof statusItemSchema>;

const base = {
  id: z.string().min(1),
  threadId: z.string().min(1),
  createdAt: z.number(),
  /** Markdown: the message, the question, the status summary, or the HTML block's caption. */
  text: z.string(),
};

/** One message the agent sent to the user with send_user_message, as stored. */
export const userMessageSchema = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("markdown") }).strict(),
  z
    .object({
      ...base,
      kind: z.literal("decision"),
      options: z.array(z.string().min(1)).min(LIMITS.minOptions).max(LIMITS.maxOptions),
      /** The option the user picked, once they picked one. */
      answer: z.string().nullable(),
    })
    .strict(),
  z
    .object({
      ...base,
      kind: z.literal("status"),
      title: z.string().min(1),
      tone: toneSchema,
      items: z.array(statusItemSchema),
    })
    .strict(),
  z
    .object({ ...base, kind: z.literal("html"), title: z.string().nullable(), html: z.string().min(1) })
    .strict(),
]);
export type UserMessage = z.infer<typeof userMessageSchema>;

/**
 * The tool's parameters. One flat object rather than a union, because some
 * providers accept only a plain object schema at the root; `parseToolInput`
 * checks the fields each kind needs.
 */
export const toolParameters = z.object({
  kind: z
    .enum(KINDS)
    .optional()
    .describe(
      'markdown (default): a plain message. decision: a question with 2-6 options the user answers with one click. status: a card with a title, a tone, and optional checklist items. html: a small self-contained HTML page (chart, table, diagram) shown in a sandboxed frame.',
    ),
  text: z
    .string()
    .min(1)
    .max(LIMITS.text)
    .describe(
      "Markdown shown to the user. For markdown, the message. For decision, the question. For status, a short summary under the title. For html, a one-line caption.",
    ),
  title: z.string().min(1).max(LIMITS.title).optional().describe("status: the card title (required). html: an optional heading."),
  tone: toneSchema.optional().describe("status: info (default), progress, success, warning, or error."),
  items: z
    .array(
      z.object({
        label: z.string().min(1).max(LIMITS.itemLabel),
        tone: toneSchema.optional(),
        note: z.string().max(LIMITS.itemNote).optional(),
      }),
    )
    .max(LIMITS.maxItems)
    .optional()
    .describe("status: up to 20 checklist rows, each with its own tone and an optional note."),
  options: z
    .array(z.string().min(1).max(LIMITS.option))
    .optional()
    .describe("decision: 2-6 short, distinct answers. The pick comes back to you as a user message."),
  html: z
    .string()
    .min(1)
    .max(LIMITS.html)
    .optional()
    .describe("html: a complete small page with inline CSS and JS only. It cannot load network resources."),
});
export type ToolInput = z.infer<typeof toolParameters>;

/** One of the user's own messages in the feed. */
export const userPromptSchema = z
  .object({
    id: z.string(),
    createdAt: z.number(),
    text: z.string(),
    attachments: z.number().int().nonnegative(),
  })
  .strict();
export type UserPrompt = z.infer<typeof userPromptSchema>;

export const feedEntrySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user"), prompt: userPromptSchema }).strict(),
  z.object({ type: z.literal("message"), message: userMessageSchema }).strict(),
]);
export type FeedEntry = z.infer<typeof feedEntrySchema>;

export const feedSchema = z
  .object({
    threadId: z.string(),
    quiet: z.boolean(),
    /** Oldest first. */
    entries: z.array(feedEntrySchema),
    /** Older entries left out of `entries`. */
    truncated: z.boolean(),
    /**
     * Ids of the recent user-role messages the feed leaves out because the
     * user did not type them (another thread, an agent, or bb sent them), so
     * the app can tell them from a prompt the feed has not read yet.
     */
    otherUserIds: z.array(z.string()),
  })
  .strict();
export type Feed = z.infer<typeof feedSchema>;

/** One line on what the agent in a quiet thread is doing. */
export const activitySchema = z
  .object({
    /** tool: a work item in flight. reply: the agent's latest reply line. workers: the thread is idle, waiting on running child threads. */
    kind: z.enum(["tool", "reply", "workers"]),
    text: z.string().min(1),
  })
  .strict();
export type Activity = z.infer<typeof activitySchema>;

const threadTarget = z.object({ threadId: z.string().min(1) }).strict();

export const rpcContract = defineRpcContract({
  feed: { input: threadTarget, output: feedSchema },
  activity: { input: threadTarget, output: z.object({ threadId: z.string(), activity: activitySchema.nullable() }).strict() },
  quietThreads: {
    input: z.object({ threadIds: z.array(z.string().min(1)).max(500) }).strict(),
    output: z.object({ quiet: z.array(z.string()) }).strict(),
  },
  setQuiet: {
    input: threadTarget.extend({ quiet: z.boolean() }).strict(),
    output: z.object({ threadId: z.string(), quiet: z.boolean() }).strict(),
  },
  coordinatorThreads: {
    input: z.object({ threadIds: z.array(z.string().min(1)).max(500) }).strict(),
    output: z.object({ coordinator: z.array(z.string()) }).strict(),
  },
  setRole: {
    input: threadTarget.extend({ role: z.enum(ROLES) }).strict(),
    output: z.object({ threadId: z.string(), role: z.enum(ROLES) }).strict(),
  },
  answer: {
    input: threadTarget.extend({ messageId: z.string().min(1), option: z.string().min(1) }).strict(),
    output: userMessageSchema,
  },
});

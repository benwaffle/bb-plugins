import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const DEFAULT_MIN_TOOL_CALLS = 5;
export const DEFAULT_MIN_TURN_SECONDS = 120;
export const DEFAULT_CONTEXT_CHARACTERS = 60_000;

export const modelSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9.\-[\]]{0,99}$/,
    "Model names use lowercase letters, digits, dots, dashes, and brackets, like claude-sonnet-5-5 or sonnet",
  );

export const claudePathSchema = z
  .string()
  .refine(
    (value) => value === "" || value.startsWith("/"),
    "Leave empty to search PATH, or give an absolute path to the claude binary",
  );

export const minToolCallsSchema = z.number().int().min(1).max(1_000);
export const minTurnSecondsSchema = z.number().int().min(10).max(86_400);
export const contextCharactersSchema = z.number().int().min(8_000).max(400_000);

// ---------------------------------------------------------------------------
// Host entry: one tool-less `claude -p` request on the primary machine.

export const usageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheReadInputTokens: z.number().int().nonnegative(),
    cacheCreationInputTokens: z.number().int().nonnegative(),
    /** What claude reports at list prices; plan users are not billed this. */
    costUsd: z.number().nonnegative(),
  })
  .strict();

export type Usage = z.infer<typeof usageSchema>;

export const completeInputSchema = z
  .object({
    system: z.string().min(1),
    prompt: z.string().min(1),
    model: modelSchema,
    /** `null` searches PATH and the usual install directories. */
    claudePath: z.string().min(1).nullable(),
    timeoutMs: z.number().int().positive(),
  })
  .strict();

export type CompleteInput = z.infer<typeof completeInputSchema>;

export const failureCodeSchema = z.enum(["not_found", "timeout", "request_failed"]);

export type FailureCode = z.infer<typeof failureCodeSchema>;

export const completeOutputSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      text: z.string(),
      durationMs: z.number().int().nonnegative(),
      usage: usageSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      code: failureCodeSchema,
      message: z.string().min(1),
    })
    .strict(),
]);

export type CompleteOutput = z.infer<typeof completeOutputSchema>;

export const hostStatusInputSchema = z
  .object({ claudePath: z.string().min(1).nullable() })
  .strict();

export const hostStatusSchema = z
  .object({
    claudePath: z.string().nullable(),
    loggedIn: z.boolean().nullable(),
    message: z.string().nullable(),
  })
  .strict();

export type HostStatus = z.infer<typeof hostStatusSchema>;

export const hostContract = defineRpcContract({
  complete: { input: completeInputSchema, output: completeOutputSchema },
  status: { input: hostStatusInputSchema, output: hostStatusSchema },
});

// ---------------------------------------------------------------------------
// Notes and the app RPC.

export const tagSchema = z.enum(["heads_up", "you_should_know"]);
export type Tag = z.infer<typeof tagSchema>;

/**
 * - `shown`: on screen, waiting for an answer.
 * - `known`: Knew this already, or Understood after Learn more.
 * - `discussed`: quoted into the composer with Chat in main session.
 * - `dismissed`: closed without marking the topic known.
 * - `expired`: the conversation moved on before anyone answered.
 */
export const noteStatusSchema = z.enum(["shown", "known", "discussed", "dismissed", "expired"]);
export type NoteStatus = z.infer<typeof noteStatusSchema>;

export const noteSchema = z
  .object({
    id: z.string(),
    threadId: z.string(),
    projectId: z.string(),
    tag: tagSchema,
    text: z.string(),
    topic: z.string(),
    status: noteStatusSchema,
    createdAt: z.number(),
    /** Markdown bullets, once Learn more has fetched them. */
    explanation: z.string().nullable(),
  })
  .strict();

export type Note = z.infer<typeof noteSchema>;

export const threadStateSchema = z
  .object({
    threadId: z.string(),
    enabled: z.boolean(),
    checking: z.boolean(),
    note: noteSchema.nullable(),
    explaining: z.boolean(),
  })
  .strict();

export type ThreadState = z.infer<typeof threadStateSchema>;

export const noteActionSchema = z.enum(["known", "dismiss", "discussed"]);
export type NoteAction = z.infer<typeof noteActionSchema>;

export const overrideScopeSchema = z.enum(["thread", "project"]);

export const overridesSchema = z
  .object({
    projects: z.record(z.string(), z.boolean()),
    threads: z.record(z.string(), z.boolean()),
  })
  .strict();

export type Overrides = z.infer<typeof overridesSchema>;

const noteTarget = z.object({ noteId: z.string().min(1) }).strict();

export const rpcContract = defineRpcContract({
  get: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: threadStateSchema,
  },
  learn: { input: noteTarget, output: noteSchema },
  act: {
    input: noteTarget.extend({ action: noteActionSchema }).strict(),
    output: noteSchema,
  },
  setOverride: {
    input: z
      .object({
        scope: overrideScopeSchema,
        id: z.string().min(1),
        /** `null` drops the override so the wider setting applies again. */
        enabled: z.boolean().nullable(),
      })
      .strict(),
    output: overridesSchema,
  },
  overrides: { input: z.object({}).strict(), output: overridesSchema },
});

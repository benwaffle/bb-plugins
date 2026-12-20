import {
  defineRpcContract,
  type ExperimentalHostSignals,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { RUN_NAME_PATTERN, THREAD_ID_PATTERN } from "./names.js";

const runName = z.string().regex(RUN_NAME_PATTERN);
const storageRoot = z.string().min(1).max(4096);

export const feedEventSchema = z.union([
  z.object({ id: z.number().int().positive(), data: z.string(), done: z.boolean() }).strict(),
  z
    .object({
      id: z.number().int().positive(),
      skipped: z.enum(["too-long", "invalid-json"]),
    })
    .strict(),
]);

export const feedCursorSchema = z
  .object({ offset: z.number().int().nonnegative(), line: z.number().int().nonnegative() })
  .strict();

const feedReadSchema = z
  .object({
    exists: z.boolean(),
    events: z.array(feedEventSchema),
    cursor: feedCursorSchema,
    reset: z.boolean(),
    more: z.boolean(),
    capped: z.boolean(),
  })
  .strict();

const runTarget = { storageRoot, thread: z.string().regex(THREAD_ID_PATTERN), run: runName };

/** Pages that mention the run but were left alone or only partly inlined, with the reason. */
const pageNotes = z.array(z.object({ page: z.string(), note: z.string() }).strict());

/** Methods the server calls on the host that owns the thread's storage. */
export const hostContract = defineRpcContract({
  init: {
    input: z.object({ ...runTarget, reset: z.boolean(), client: z.string() }).strict(),
    output: z
      .object({ created: z.boolean(), lines: z.number().int().nonnegative(), pages: z.array(z.string()), notes: pageNotes })
      .strict(),
  },
  append: {
    input: z.object({ ...runTarget, lines: z.array(z.string()).min(1).max(1000) }).strict(),
    output: z.object({ appended: z.number().int().nonnegative() }).strict(),
  },
  writeClient: {
    input: z.object({ ...runTarget, client: z.string() }).strict(),
    output: z.object({ written: z.boolean(), pages: z.array(z.string()), notes: pageNotes }).strict(),
  },
  /** Inline the run's current client into the pages in live/ that include it. */
  inlinePages: {
    input: z.object(runTarget).strict(),
    output: z
      .object({
        client: z.boolean(),
        pages: z.array(z.string()),
        notes: pageNotes,
      })
      .strict(),
  },
  read: {
    input: z
      .object({
        ...runTarget,
        cursor: feedCursorSchema,
        skipThrough: z.number().int().nonnegative(),
        maxEvents: z.number().int().positive().max(10_000),
      })
      .strict(),
    output: feedReadSchema,
  },
  watch: {
    input: z
      .object({ ...runTarget, watchId: z.string().uuid(), cursor: feedCursorSchema })
      .strict(),
    output: z.object({ watching: z.boolean() }).strict(),
  },
  unwatch: {
    input: z.object({ watchId: z.string().uuid() }).strict(),
    output: z.object({ stopped: z.boolean() }).strict(),
  },
});

/** Pushes from a host watch to the server, one per batch of new lines. */
export const hostSignals = {
  events: {
    payload: z
      .object({
        watchId: z.string().uuid(),
        events: z.array(feedEventSchema),
        cursor: feedCursorSchema,
        reset: z.boolean(),
        capped: z.boolean(),
      })
      .strict(),
  },
  watchError: {
    payload: z.object({ watchId: z.string().uuid(), message: z.string() }).strict(),
  },
} satisfies ExperimentalHostSignals;

export type HostContract = typeof hostContract;
export type HostSignals = typeof hostSignals;

/**
 * Runtime constants shared by the server and the app. The app bundle may not
 * import the bare `@get-bb/plugin-sdk`, so it takes these from here and
 * imports `contract.ts` type-only.
 */

/** Realtime channel; payload `{ threadId }` when that thread's feed or mode changes. */
export const REALTIME_CHANNEL = "changed";

/** Realtime channel; payload `{ threadId, activity }` when that thread's activity line changes. */
export const ACTIVITY_CHANNEL = "activity";

/** The agent tool that shows a message to the user in a quiet thread. */
export const TOOL_NAME = "send_user_message";

/** The thread metadata key that turns quiet mode on (`true`) for a thread. */
export const QUIET_KEY = "quiet";

export const KINDS = ["markdown", "decision", "status", "html"] as const;
export type MessageKind = (typeof KINDS)[number];

export const TONES = ["info", "progress", "success", "warning", "error"] as const;
export type Tone = (typeof TONES)[number];

export const LIMITS = {
  text: 20_000,
  title: 120,
  option: 120,
  minOptions: 2,
  maxOptions: 6,
  itemLabel: 200,
  itemNote: 400,
  maxItems: 20,
  html: 100_000,
  projectInstructions: 8_000,
} as const;

/** The message a decision answer sends to the agent as the user. */
export function answerText(question: string, option: string): string {
  const firstLine = question.split(/\r?\n/u).find((line) => line.trim().length > 0) ?? question;
  const quoted = firstLine.trim().replace(/\s+/gu, " ");
  const short = quoted.length > 200 ? `${quoted.slice(0, 199)}…` : quoted;
  return `Answer to "${short}": ${option}`;
}

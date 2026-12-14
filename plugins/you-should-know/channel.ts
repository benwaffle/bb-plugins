/**
 * Runtime constants shared by the server and the app. The app bundle may not
 * import the bare `@get-bb/plugin-sdk`, so it takes these from here and
 * imports `contract.ts` type-only.
 */

/** Realtime channel; payload `{ threadId }` when that thread's note changes. */
export const REALTIME_CHANNEL = "changed";

export const TAG_LABELS = {
  heads_up: "Heads up",
  you_should_know: "You should know",
} as const;

export const QUOTE_INTRO = "Here is a note offered by a side agent:";

/**
 * What Chat in main session puts in the composer: the intro line, then the
 * note as a Markdown quote, then an empty line for the user's own words.
 */
export function quoteNote(text: string): string {
  const quoted = text
    .split(/\r?\n/u)
    .map((line) => (line.trim().length === 0 ? ">" : `> ${line}`))
    .join("\n");
  return `${QUOTE_INTRO}\n${quoted}\n\n`;
}

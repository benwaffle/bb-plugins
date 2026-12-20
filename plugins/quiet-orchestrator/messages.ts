import { LIMITS } from "./channel.js";
import type { ToolInput, UserMessage } from "./contract.js";

export type ParseResult = { ok: true; message: UserMessage } | { ok: false; error: string };

interface Identity {
  id: string;
  threadId: string;
  createdAt: number;
}

const FIELDS_BY_KIND = {
  markdown: [],
  decision: ["options"],
  status: ["title", "tone", "items"],
  html: ["title", "html"],
} as const satisfies Record<UserMessage["kind"], readonly (keyof ToolInput)[]>;

const OPTIONAL_FIELDS = ["title", "tone", "items", "options", "html"] as const;

/**
 * Turns the tool's flat parameters into one stored message, or says which
 * field is missing or does not belong to the kind, so the agent can retry.
 */
export function parseToolInput(input: ToolInput, identity: Identity): ParseResult {
  const kind = input.kind ?? "markdown";
  const allowed: readonly string[] = FIELDS_BY_KIND[kind];
  const stray = OPTIONAL_FIELDS.filter((field) => input[field] !== undefined && !allowed.includes(field));
  if (stray.length > 0) {
    return { ok: false, error: `${stray.join(", ")} ${stray.length === 1 ? "does" : "do"} not apply to kind "${kind}"; leave ${stray.length === 1 ? "it" : "them"} out.` };
  }
  const text = input.text.trim();
  if (text.length === 0) return { ok: false, error: "text is empty." };
  switch (kind) {
    case "markdown":
      return { ok: true, message: { ...identity, kind, text } };
    case "decision": {
      const options = (input.options ?? []).map((option) => option.trim()).filter((option) => option.length > 0);
      if (options.length < LIMITS.minOptions || options.length > LIMITS.maxOptions) {
        return { ok: false, error: `decision needs ${LIMITS.minOptions}-${LIMITS.maxOptions} options; got ${options.length}.` };
      }
      if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) {
        return { ok: false, error: "decision options must be distinct." };
      }
      return { ok: true, message: { ...identity, kind, text, options, answer: null } };
    }
    case "status": {
      const title = input.title?.trim() ?? "";
      if (title.length === 0) return { ok: false, error: "status needs a title." };
      const items = (input.items ?? []).map((item) => ({
        label: item.label.trim(),
        tone: item.tone ?? null,
        note: item.note?.trim() || null,
      }));
      return { ok: true, message: { ...identity, kind, text, title, tone: input.tone ?? "info", items } };
    }
    case "html": {
      const html = input.html?.trim() ?? "";
      if (html.length === 0) return { ok: false, error: "html needs the html field: a complete small page." };
      return { ok: true, message: { ...identity, kind, text, title: input.title?.trim() || null, html } };
    }
  }
}

/** What the tool tells the agent after a message is shown. */
export function deliveredText(message: UserMessage): string {
  const what = message.kind === "markdown" ? "message" : `${message.kind} message`;
  const after =
    message.kind === "decision"
      ? " The user's pick arrives as a user message starting with \"Answer to\"; carry on with other work until then."
      : "";
  return `Shown to the user as a ${what} (${message.id}).${after}`;
}

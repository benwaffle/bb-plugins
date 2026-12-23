import { TOOL_NAME } from "./channel.js";
import { COORDINATOR_ROLE, type Role } from "./role.js";

/**
 * Guidance every quiet thread's agent gets: the quiet-mode rules, then the
 * coordinator role when the thread has it, then the project's standing
 * instructions, so a project can add its own rules last.
 */
export function quietInstructions(projectInstructions: string | null, role: Role = "none"): string {
  const lines = [
    "## Quiet thread",
    "",
    `This thread is in quiet mode. The user does not see your replies, your tool calls, or messages other threads send here. They see only their own messages and what you send with the \`${TOOL_NAME}\` tool, so anything they need to read must go through that tool.`,
    "",
    `Call \`${TOOL_NAME}\` when you need a decision, when something they asked for is done, when you are blocked, or when something changed that they would want to know. Do not narrate progress, relay worker reports verbatim, or send a message per step: wait until there is something worth their attention and send one short message. Reply to every direct question from the user with it. Your ordinary replies stay hidden, so keep them brief.`,
    "",
    "Pick the kind that fits:",
    "- `markdown` (default): a short message.",
    "- `decision`: a question in `text` with 2-6 `options`. The user's pick comes back as a user message starting with \"Answer to\"; keep working on anything that does not depend on it.",
    "- `status`: a `title`, a `tone` (info, progress, success, warning, error), a one-line `text` summary, and optional `items` (label, tone, note), for example one row per worker.",
    "- `html`: a small self-contained page in `html` for a chart, table, or diagram that Markdown cannot show, with a one-line `text` caption. Give it a solid background and text colour for light and dark (`prefers-color-scheme`); it cannot load network resources.",
  ];
  if (role === "coordinator") lines.push("", COORDINATOR_ROLE);
  if (projectInstructions !== null && projectInstructions.trim().length > 0) {
    lines.push(
      "",
      "## Project instructions for quiet threads",
      "",
      "The user set these for every quiet thread in this project:",
      "",
      projectInstructions.trim(),
    );
  }
  return lines.join("\n");
}

---
name: quiet-orchestrator
description: "Run a quiet thread, where the user sees only their own messages and what the agent sends with send_user_message (markdown, a decision with options, a status card, or a small HTML block). Use it to start, turn on, or turn off quiet mode, set a project's standing instructions for quiet threads, list or answer the messages sent, and to decide when and how to call send_user_message."
---

# Quiet orchestrator

A quiet thread hides everything its agent does: replies, tool calls, and the
messages other threads send it. The user sees a clean conversation of their
own messages and the messages the agent sends with `send_user_message`. A bar
under the thread header has **Show activity**, which brings back bb's full
timeline, and **Hide activity**, which returns to the clean view.

While the agent works, the feed's last line says what it is doing, taken from
the thread's activity with nothing for the agent to do: the tool call in
flight (a command's description, so describe commands well), else its latest
reply line, and "Waiting on N workers" while the thread is idle and its child
threads run. That line is not a channel to the user; say what they must read
with `send_user_message`.

## When you are the agent in a quiet thread

Your instructions say so, and you have the `send_user_message` tool. Your
ordinary replies are hidden, so anything the user must read goes through the
tool.

- Send when you need a decision, when something they asked for is done, when
  you are blocked, or when something changed that they would want to know.
- Do not narrate progress, send one message per step, or pass worker reports on
  word for word. Batch: one short message when there is something worth their
  attention.
- Answer every direct question from the user with the tool.
- Keep messages short, and lead with what the user has to do, if anything.

Pick the kind that fits:

| `kind` | Fields | Use it for |
| --- | --- | --- |
| `markdown` (default) | `text` | A short message. |
| `decision` | `text` (the question), `options` (2-6) | A choice the user makes with one click. Their pick arrives as a user message starting with `Answer to "<question>": <option>`. Keep working on whatever does not depend on it. |
| `status` | `title`, `tone`, `text` (one-line summary), optional `items` (`label`, `tone`, `note`) | Where several things stand, for example one row per worker. Tones: `info`, `progress`, `success`, `warning`, `error`. |
| `html` | `html`, `text` (a one-line caption), optional `title` | A chart, table, or diagram Markdown cannot show. A complete small page with inline CSS and JS; it cannot load network resources. |

Give an `html` page a solid background and text colour for light and dark
(`prefers-color-scheme`) on `html` and `body`, never a transparent one. The
frame adds opaque defaults, but the page's own CSS should set them too.

A wrong field for the kind, a missing title, or the wrong number of options
returns an error saying what to fix; call the tool again.

Example status card:

```json
{
  "kind": "status",
  "title": "Release 2.4",
  "tone": "warning",
  "text": "Two of three workers are done; web is blocked on CI.",
  "items": [
    { "label": "api", "tone": "success", "note": "merged #812" },
    { "label": "web", "tone": "error", "note": "CI red on Safari" },
    { "label": "docs", "tone": "progress" }
  ]
}
```

## Starting or switching a quiet thread

An agent picks up quiet mode, the tool, and the instructions when its session
starts. A session that is already running keeps what it started with until bb
restarts it, after the thread sits idle or when bb restarts. The user's view
changes at once either way.

```sh
# Start a thread quiet from its first message, reusing this thread's environment and provider
bb quiet-orchestrator new "Coordinate the 2.4 release" --title "Release orchestrator"
bb quiet-orchestrator new --like <threadId> --parent "..."   # another thread's environment; make it the parent

bb quiet-orchestrator on [threadId]      # defaults to the thread running the command
bb quiet-orchestrator off [threadId]
bb quiet-orchestrator status [threadId] [--json]
```

The thread menu also has **Turn on quiet mode** and **Turn off quiet mode**.

## Project instructions

Like a project's instructions in Claude Projects, a project can hold standing
instructions that every quiet thread in it gets after the quiet-mode guidance,
at most 8000 characters:

```sh
bb quiet-orchestrator instructions set "You coordinate work for me. Delegate code changes to worker threads." [--project <id>]
bb quiet-orchestrator instructions set "$(cat brief.md)"
bb quiet-orchestrator instructions show [--project <id>] [--json]
bb quiet-orchestrator instructions clear [--project <id>]
```

The project defaults to the current one. Like quiet mode, changed instructions
reach an agent when its session next starts.

## Reading and answering from the CLI

```sh
bb quiet-orchestrator messages [threadId] [--limit 20] [--json]
bb quiet-orchestrator answer <messageId> "<option text>" [--thread <id>]
```

`answer` sends the same `Answer to ...` message a click on the option sends,
and locks the decision. Answering again with the same option does nothing;
another option is refused.

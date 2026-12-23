---
name: quiet-orchestrator
description: "Projects: run a coordinator thread that delegates the work to worker threads and hides it, so the user sees only their own messages and what the agent sends with send_user_message (markdown, a decision with options, a status card, or a small HTML block). Use it to start a coordinator thread, turn quiet mode or the coordinator role on or off, set a project's standing instructions, list or answer the messages sent, and to decide when and how to call send_user_message and how to brief workers."
---

# Projects: a coordinator thread with hidden work

Like Claude Projects, a coordinator thread is a chat that shows only reports:
its agent hands the work to worker threads and tells the user the outcome.
It is two per-thread settings of this plugin (id `quiet-orchestrator`):

- **Quiet mode** hides the agent's work, described below.
- **The coordinator role** gives a quiet thread's agent the rules for
  delegating: spawn workers as child threads, brief each one completely,
  check their reports, tell the user the outcome, archive finished workers.
  The full rules arrive in the agent's instructions under "Coordinator role".
  A quiet thread without the role is quiet mode only.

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

## When you are the coordinator

Your instructions carry the coordinator role. In short:

- Do no hands-on work yourself; spawn a worker for it with
  `bb thread spawn --project "$BB_PROJECT_ID" --parent-self --parent-notifications stuck --title "..." --prompt-file <file>`.
  One worker per coherent piece of work; a small change goes end to end
  through one worker.
- A worker knows only its prompt. State the goal, the context and
  constraints, what done means, how to verify it, what it must not do, and
  that it reports once with `bb thread tell <your thread id>`. Authorise every
  phase up front.
- Ask the user only for real product decisions, one at a time. Verify before
  saying something is done, and say what was not verified.
- Before ending a turn, `bb thread list --parent-thread <your thread id>` and
  `bb thread archive <id>` every idle child whose work is done. Never stop or
  message threads you did not spawn, except to answer one that messaged you.

## Starting or switching a thread

An agent picks up quiet mode, the role, the tool, and the instructions when
its session starts or resumes. A session that is already running keeps what it started with until bb
restarts it, after the thread sits idle or when bb restarts. The user's view
changes at once either way.

```sh
# Start a coordinator thread (quiet, with the coordinator role) from its first message,
# reusing this thread's environment and provider
bb quiet-orchestrator new "Coordinate the 2.4 release" --title "Release coordinator"
bb quiet-orchestrator new --role none "..."                  # quiet mode only, no role
bb quiet-orchestrator new --like <threadId> --parent "..."   # another thread's environment; make it the parent

bb quiet-orchestrator role show [threadId] [--json]
bb quiet-orchestrator role set coordinator|none [threadId]   # applies only while quiet mode is on

bb quiet-orchestrator on [threadId]      # defaults to the thread running the command
bb quiet-orchestrator off [threadId]
bb quiet-orchestrator status [threadId] [--json]
```

The thread menu also has **Turn on quiet mode** and **Turn off quiet mode**,
and in a quiet thread **Turn on coordinator role** and **Turn off coordinator
role**. Threads made quiet before the role existed keep working as before:
they have no role until it is turned on.

## Project instructions

Like a project's instructions in Claude Projects, a project can hold standing
instructions that every quiet thread in it gets after the quiet-mode guidance
and the coordinator role, so a project can add its own rules, at most 8000
characters:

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

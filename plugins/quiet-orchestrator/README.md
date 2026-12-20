# Quiet orchestrator

A thread mode for long-lived orchestrator threads whose timelines fill up with
tool calls, worker reports, and status prose. In a quiet thread the agent's
work is hidden, and you see a clean conversation: your own messages and the
messages the agent sends you with its `send_user_message` tool. **Show
activity** in the bar under the thread header brings back bb's full timeline;
**Hide activity** returns to the clean view.

`send_user_message` sends one of four kinds:

- **markdown**: a short message, rendered like a chat message.
- **decision**: a question with 2-6 options. One click sends your pick to the
  agent as `Answer to "<question>": <option>` and locks the card. The agent
  does not wait for it.
- **status**: a card with a title, a tone (info, progress, success, warning,
  error), a summary, and optional checklist rows, for example one per worker.
- **html**: a small page for a chart, table, or diagram, in a sandboxed frame
  with scripts but no network and no access to bb, on an opaque light or dark
  background.

Each project can hold standing instructions that every quiet thread in it
gets, in the spirit of a project's instructions in Claude Projects.

Messages other threads send a quiet thread (worker reports) stay hidden with
the rest of the agent's activity; the agent reads them and tells you what
matters.

## Use

```sh
bb quiet-orchestrator new "Coordinate the 2.4 release" --title "Release orchestrator"
bb quiet-orchestrator on <threadId>          # or Thread menu → Turn on quiet mode
bb quiet-orchestrator instructions set "Delegate code changes to worker threads; report blockers at once."
bb quiet-orchestrator messages <threadId>
bb quiet-orchestrator answer <messageId> "release"
```

An agent gets `send_user_message` and the quiet-mode instructions when its
session starts. `new` starts a thread that has them from its first message,
in the same environment and provider as the thread you run it from (or
`--like <threadId>`). Turning quiet mode on for a thread that is already
running changes your view at once, but its agent keeps the session it started
with until bb restarts that session, after the thread sits idle or when bb
restarts.

The skill in [skills/quiet-orchestrator](skills/quiet-orchestrator/SKILL.md)
tells agents when and how to send messages, and lists every command.

## How it works

- Quiet mode is `{ "quiet": true }` in the thread's metadata for this plugin.
  `bb.agents.configure` gives such threads the tool and the instructions;
  other threads get neither.
- Sent messages live in the plugin's key-value store, at most 300 per
  thread, and are deleted with the thread. Project instructions live there
  too.
- The view is a thread header row. In a quiet thread it marks the pane, hides
  bb's timeline column with one CSS rule keyed on that mark, and draws its
  own scrolling feed in the timeline's place, above bb's composer. Your
  messages come from the thread's conversation outline, keeping only
  messages you sent; messages from other threads, the system, or agents are
  left out. **Show activity** removes the mark, so bb's timeline is
  untouched.

## Limits

- The feed is drawn by the plugin, not by bb's timeline, so it does not have
  bb's message actions (copy, edit, fork) or links into the timeline. Use
  **Show activity** for those.
- It shows your last 100 messages and the last 300 entries.
- A running agent session does not pick up quiet mode until it restarts; see
  above.
- The plugin finds bb's timeline column by the `data-scroll-attached`,
  `data-page-scroll-viewport`, `data-scroll-footer`, and `data-split-pane-id`
  attributes. A bb release that renames them breaks the clean view (the bar
  still shows, and bb's timeline stays visible), not the thread.

### What would make this simpler in bb

bb folds a plugin tool's row into the turn's "ran N tools" summary, so a
plugin cannot show `send_user_message` rows inline in bb's own timeline, and
no slot lets a plugin hide timeline rows. One small bb change would let the
plugin drop its feed and use bb's timeline: a per-thread timeline filter slot
(or a tool `presentation` flag) that keeps a tool's row at the top level with
its plugin renderer and collapses every other agent row for that thread.

## Develop

```sh
npm install            # at the repository root
npm run check          # types:check, typecheck, test, build
```
